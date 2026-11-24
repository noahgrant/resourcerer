import { getNestedValue, isDeepEqual, result, uniqueId, urlError } from "./utils.js";

import Events from "./events.js";
import sync, { type SyncOptions } from "./sync.js";
import Collection, { type CollectionConstructor } from "./collection.js";
import { NestedKeys, ResourceConfigObj, ResourceKeys } from "./types.js";
import { invalidate } from "./model-cache.js";
import CanonicalModel from "./canonical-model.js";
import CanonicalModelCache from "./canonical-model-cache.js";

export type ConstructorOptions = {
  collection?: Collection;
  parse?: boolean;
};

export type CanonicalId = string | number;

export type CanonicalModelSubscription<
  M extends Record<string, any> = Record<string, any>,
  C extends Record<string, any> = Record<string, any>,
> = {
  Model: typeof CanonicalModel<C>;
  /**
   * Notably, for our subscriptions, this is the field that corresponds to the canonical model's
   * id, not the field for the subscribing model's id. It can be a dot-separated string for nested
   * fields, or a function that returns the id or a list of ids (ie, when the ids live in an
   * array). The function may receive partial attributes, so it should be defensive.
   */
  idField?: NestedKeys<M> | ((attrs: Partial<M>) => CanonicalId | CanonicalId[] | null | undefined);
  // the id is that of the canonical model that was updated, which is useful when a model
  // subscribes to multiple canonical models of the same class via an idField function
  fromSource?: (attrs: Partial<C>, currentTarget: Partial<M>, id: CanonicalId) => Partial<M>;
  toSource?: (attrs: Partial<M>, currentSource: Partial<C>, id: CanonicalId) => Partial<C>;
};

export type SetOptions = {
  silent?: boolean;
  unset?: boolean;
  source?: "subscription" | "self";
  subscribe?: boolean;
};

const RESERVED_OPTION_KEYS = [
  "Model",
  "comparator",
  "parse",
  "collection",
  "silent",
  "method",
  "unset",
];

/**
 * The Model class should be extended for any resource that is singular, as in not a list of items.
 * It is the core class used to represent server data in the client application (Collections are
 * wrappers around lists of Model instances). Its responsibilities revolve around two aspects:
 *
 * 1. Keeping a reference to server data. This is kept within the `attributes` property, though you
 *    should never need to access `attributes` directly. Instead, use .toJSON() to get the full data
 *    object, .get() to get a single property, and .set() to set properties.
 * 2. Interfacing with the sync module to make server requests. These happen with the .fetch(),
 *    .save(), and .destroy() methods, the former two of which also update its representation using
 *    the methods listed in the first step.
 */
export default class Model<
  T extends Record<string, any> = Record<string, any>,
  O extends Record<string, any> = Record<string, any>,
> extends Events<[]> {
  cid: string;
  id: string | number;
  attributes: T;
  readonly urlOptions: O = {} as O;
  collection?: Collection;
  lazy?: boolean;
  refetching?: boolean;
  measure?: boolean | ((config: ResourceConfigObj) => boolean);
  isEmptyModel?: boolean;

  /**
   * @param {object} attributes - initial server data representation to be kept on the model
   * @param {object} options - generic map. in the default constructor, use:
   *     url() method
   *   * parse {boolean} - if true, runs the initial attributes through the parse function beefore
   *     setting on the model
   *   * collection {Collection} - links this model to a collection, if applicable
   *   * ...any other options that .set() takes, as well as any other key-value pair that can be
   *     passed to the `url` function
   */
  constructor(
    attributes?: Partial<T>,
    options: O & SetOptions & ConstructorOptions = {} as O & SetOptions & ConstructorOptions,
  ) {
    super();

    this.cid = uniqueId("c");
    this.attributes = {} as T;

    if (options.collection) {
      this.collection = options.collection;
    }

    if (options.parse) {
      attributes = this.parse(attributes, options) || ({} as T);
    }

    this.urlOptions = Object.keys(options).reduce(
      (memo, key) =>
        Object.assign(memo, !RESERVED_OPTION_KEYS.includes(key) ? { [key]: options[key] } : {}),
      {} as O,
    );

    const attrs = { ...result(this.constructor, "defaults"), ...attributes };

    /**
     * There's no need to explicitly subscribe to canonical models here: because the model starts
     * with no attributes, any canonical ids in the initial attributes are new, and the set call
     * will subscribe to them (unless `subscribe: false` is passed) before broadcasting the set.
     */
    this.set(attrs, options);
  }

  /**
   * This is the field that collections will use to index models and also to consider models unique.
   * Override this on a Model if appropriate for the indexing to happen on a different field.
   * Regardless, the value at this attribute will be set to model.id, the id field directly on the
   * model (not in attributes).
   */
  static idAttribute = "id";

  /**
   * This is a list of keys (could be attribute keys, but also keys passed in from the options
   * object when instantiated) that resourcerer should take into account when determining how to
   * cache a model and consider models to be identical. Can also be a function that returns an
   * object.
   */
  static dependencies: Array<string | ((attrs: Record<string, any>) => Record<string, any>)> = [];

  /**
   * Use this to override the default library-wide cacheTimeout set in the config.
   */
  static cacheTimeout: number;

  /**
   * Default attributes on a model. Can be an object or a function that returns an object.
   */
  static defaults = {};

  /**
   * Use this to tell resourcerer to track this model's request time via the `track` method added
   * in the resourcerer configuration file. This can be a boolean or a function that returns a
   * boolean. If the latter, it takes a the resource config object as an argument.
   */
  static measure: boolean | ((config: ResourceConfigObj) => boolean) = false;

  static subscriptions: CanonicalModelSubscription[] = [];

  static CanonicalModel: (new (...args: any[]) => CanonicalModel<any>) | null = null;

  /**
   * Use this to list resource keys that should be invalidated from the ModelCache after any
   * successful write request (save or destroy) on this model or its parent collection. Because
   * invalidation and refetch can happen in the same JS stack, the invalidation is deferred via
   * setTimeout so that any refetch() calls in the same .then() chain can still find the model
   * in the cache before it is removed.
   */
  static invalidates: ResourceKeys[] = [];

  /**
   * Returns a copy of the model's `attributes` object. Use this method to get the current entire
   * server data representation.
   */
  toJSON(): T {
    return { ...this.attributes };
  }

  /**
   * Proxies the `sync` module by default, but this can be overridden for custom behavior.
   */
  sync(...args: Parameters<typeof sync>): Promise<[any, Response]> {
    return sync.call(this, ...args);
  }

  /**
   * Gets the value of an attribute.
   */
  get<K extends keyof T>(attr: K): T[K] {
    return this.attributes[attr];
  }

  /**
   * Gets the value of multiple attributes.
   */
  pick<K extends keyof T>(...attrs: K[]): Pick<T, K> {
    return attrs.reduce(
      (memo, attr) => Object.assign(memo, this.has(attr) ? { [attr]: this.get(attr) } : {}),
      {} as Pick<T, K>,
    );
  }

  /**
   * Returns true if there is a defined value at a given attribute key.
   */
  has(attr: keyof T): boolean {
    return ![undefined, null].includes(this.get(attr));
  }

  /**
   * This is how we change attribute values on a model. When we call .save(), this happens before
   * the request fires, and when we call .fetch(), this happens after the request returns. Unless
   * called with a {silent: true} flag, this will trigger an update for all subscribed components
   * to reflect the new changes.
   */
  set(attrs: Partial<T> = {}, options: SetOptions = {}): this {
    const prevId = this.id;
    // keep a shallow copy of the previous attributes so that we can tell if any canonical model
    // ids have changed after the set. a shallow copy is enough even for nested id fields (ie
    // `updated_by.id`) because set replaces top-level values rather than mutating them, so the
    // copy keeps references to the old nested objects.
    const prevAttrs = { ...this.attributes };
    let hasSomethingChanged = false;

    // For each `set` attribute, update or delete the current value.
    for (let attr of Object.keys(attrs)) {
      if (!hasSomethingChanged && !isDeepEqual(this.attributes[attr], attrs[attr] as T[keyof T])) {
        hasSomethingChanged = true;
      }

      options.unset ?
        delete this.attributes[attr]
      : (this.attributes[attr as keyof T] = attrs[attr] as T[keyof T]);
    }

    // the option.source check is to prevent infinite loops of updates
    // the option.subscribe check is to prevent updating from the empty model
    if (hasSomethingChanged && options.source !== "subscription" && options.subscribe !== false) {
      this._updateSubscriptions(attrs, options, prevAttrs);
    }

    // Update the `id`.
    if ((this.constructor as typeof Model).idAttribute in attrs) {
      this.id = this.get((this.constructor as typeof Model).idAttribute);
    }

    // trigger updated for the change
    if (!options.silent && hasSomethingChanged) {
      this.triggerUpdate();

      if (this.collection && prevId && prevId !== this.id) {
        // @ts-ignore
        this.collection._updateModelReference(this.id, prevId, this);
      }
    }

    return this;
  }

  /**
   * Removes a model's attribute at a given key.
   */
  unset(attr: keyof T, options?: SetOptions): this {
    return this.set({ [attr]: undefined } as Partial<T>, { unset: true, ...options });
  }

  /**
   * Removes all attributes for a model.
   */
  clear(options?: SetOptions): this {
    const attrs: T = {} as T;

    for (let key of Object.keys(this.attributes)) {
      attrs[key as keyof T] = undefined as T[keyof T];
    }

    return this.set(attrs, { unset: true, ...options });
  }

  /**
   * Main method that preps a GET request at this model's url. This is the method the request module
   * uses to sync server data after instantiating a model. Upon returning, an update is triggered
   * for all registered components.
   */
  fetch(options: SyncOptions & SetOptions = {}) {
    options = { parse: true, method: "GET", ...options };

    return this.sync(this, options).then(([json, response]) => {
      const serverAttrs = options.parse ? this.parse(json, options) : json;

      this._subscribe(serverAttrs);
      this.set(serverAttrs, options);
      // sync update
      this.triggerUpdate();

      return [this, response] as const;
    });
  }

  /**
   * Whereas fetching data is handled declaratively by resourcerer, creates and updates occur
   * imperatively in your app via model.save(). It first sets the new properties on the model,
   * triggering an update (unless {wait: true} is passed). Then it preps a sync write request.
   */
  save(
    attrs: Partial<T>,
    options: { wait?: boolean; patch?: boolean } & SyncOptions & SetOptions = {},
  ): Promise<[this, Response]> {
    const previousAttributes = this.toJSON();

    options = { parse: true, ...options };
    attrs = attrs || this.toJSON();

    // If we're not waiting and attributes exist, save acts as `set(attr).save(null, opts)`
    if (!options.wait) {
      this.set(attrs, options);
    } else {
      options.attrs = { ...this.attributes, ...attrs };
    }

    options.method =
      this.isNew() ? "POST"
      : options.patch ? "PATCH"
      : "PUT";

    if (options.method === "PATCH") {
      options.attrs = attrs;
    }

    return this.sync(this as Model | Collection, options)
      .then(([json, response]) => {
        let serverAttrs = options.parse ? this.parse(json, options) : json;

        if (options.wait) {
          serverAttrs = { ...attrs, ...serverAttrs };
        }

        this._subscribe(serverAttrs);
        // avoid triggering any updates in the set call since we'll do it immediately after
        this.set(serverAttrs, { silent: true, ...options });
        // sync update
        this.triggerUpdate();
        this._invalidateRelated();

        return [this, response] as [this, Response];
      })
      .catch((response) => {
        if (!options.wait) {
          // keep the clear silent so that we only render when we reset attributes
          this.clear({ silent: true }).set(previousAttributes, options);
        } else {
          this.attributes = previousAttributes;
        }

        return Promise.reject(response);
      });
  }

  /**
   * Method used to send a DELETE request to the server. If part of a collection, also removes the
   * model from the collection. Pass {wait: true} for that to happen (along with an update) after
   * the request returns.
   */
  destroy(options: { wait?: boolean } & SyncOptions & SetOptions = {}): Promise<[this, Response]> {
    const request =
        this.isNew() ?
          Promise.resolve([])
        : this.sync(this as Model | Collection, { method: "DELETE", ...options }),
      collection = this.collection;
    // store as a variable because once removed, there is no collection field on the model
    const CollectionClass = collection?.constructor as CollectionConstructor | undefined;

    if (!options.wait) {
      this.triggerUpdate();
      this.collection?.remove(this, { silent: true });
    }

    return request
      .then(([json, response]) => {
        if (options.wait && !this.isNew()) {
          this.triggerUpdate();
          this.collection?.remove(this, { silent: true });
        }

        if (!this.isNew()) {
          this._removePeerSubscribers(CollectionClass);
        }

        // model orphans with subscriptions will never have a chance to unsubscribe automatically.
        this.unsubscribe();
        this._invalidateRelated();

        return [this, response] as [this, Response];
      })
      .catch((response) => {
        if (!options.wait && !this.isNew()) {
          collection?.add(this);
        }

        return Promise.reject(response);
      });
  }

  /**
   * Default url method on a model. This should only be invoked if the model belongs to a collection
   * or has a urlRoot method, both of which this method uses to append the model's id. Otherwise,
   * for models outside of a collection, they should have their own overriding url method defined.
   */
  url(options = this.urlOptions): string {
    const base =
      result(this, "urlRoot", options) || result(this.collection, "url", options) || urlError();
    const { pathname, searchParams } = new URL(base, window.location.origin);

    if (this.isNew()) {
      return base;
    }

    return (
      pathname.replace(/[^/]$/, "$&/") +
      window.encodeURIComponent(this.get((this.constructor as typeof Model).idAttribute)) +
      `${searchParams.toString() ? `?${searchParams.toString()}` : ""}`
    );
  }

  /**
   * By default, parse() is the identity function. Override this if you need special business logic
   * to transform the server response into a different form for your application that will be set
   * as attributes on the model.
   */
  parse(response: any, options: SyncOptions & SetOptions): T {
    return response;
  }

  /**
   * A model by default is considered new if it doesn't have an id property, which makes sense--it
   * hasn't been saved to the server yet. Practically, this can also be overridden to get desired
   * behavior, ie forcing a request to be POST instead of PUT or vice versa.
   */
  isNew() {
    return !this.has((this.constructor as typeof Model).idAttribute);
  }

  /**
   * This gets called:
   * - when a model is instantiated (ie directly or when it is added to a collection)
   * - when a model completes a fetch
   * - when a model is saved
   *
   * This should only happen when the model has the id field set for the canonical model. And
   * if we've already subscribed, this should have no effect.
   */
  _subscribe(attrs: Partial<T> = {}) {
    const subscriptions = this._getSubscriptions();
    const idAttribute = (this.constructor as typeof Model).idAttribute;

    if (this.isEmptyModel) {
      return;
    }

    for (const { Model: CanonicalModel, idField = idAttribute, fromSource } of subscriptions) {
      const ids = this._getCanonicalIds(idField, this.toJSON(), attrs);

      for (const id of ids) {
        this._subscribeToCanonicalModel(CanonicalModel, id, fromSource);
      }
    }
  }

  /**
   * Subscribes this model to updates on the canonical model instance at the given id.
   */
  _subscribeToCanonicalModel(
    CanonicalModel: CanonicalModelSubscription["Model"],
    id: CanonicalId,
    fromSource?: CanonicalModelSubscription["fromSource"],
  ) {
    const canonicalModel = CanonicalModelCache.getOrInsert(CanonicalModel, id);

    // remove any existing subscriptions. this could be more efficient.
    canonicalModel.offUpdate(this);

    /**
     * This callback will get invoked when the canonical model is updated by any other
     * subscribing model.
     */
    canonicalModel.onUpdate((canonicalAttrs, context) => {
      // this will keep us from an infinite loop of updates
      if (context === this || !fromSource) {
        return;
      }

      this.set(fromSource(canonicalAttrs, this.toJSON(), id) as Partial<T>, {
        source: "subscription",
      });
    }, this);
  }

  /**
   * This gets called:
   * - when it or its collection is removed from the cache
   * - when a model is removed from a collection
   * - when a model is destroyed
   *
   * Notably, it is never called in the context of the react lifecycle.
   */
  unsubscribe() {
    const subscriptions = this._getSubscriptions();
    const idAttribute = (this.constructor as typeof Model).idAttribute;

    for (const { Model: CanonicalModel, idField = idAttribute } of subscriptions) {
      for (const id of this._getCanonicalIds(idField, this.toJSON())) {
        CanonicalModelCache.getOrInsert(CanonicalModel, id).removeSubscription(this, id);
      }
    }
  }

  /**
   * When a model with subscriptions is deleted, we know that we can remove any model with that id
   * from an identical Collection class (think of two Collection instances that are filtered
   * differently).
   *
   * We do have to run through our subscriptions and pick out our CanonicalModel class. It could be
   * as easy as a static CanonicalModel property. Or it could be in our subscriptions array.
   */
  _removePeerSubscribers(CollectionClass?: CollectionConstructor) {
    if (!CollectionClass) {
      return;
    }

    const subscriptions = this._getSubscriptions();
    const idAttribute = (this.constructor as typeof Model).idAttribute;

    for (const { Model: CanonicalModel, idField = idAttribute } of subscriptions) {
      if (idField !== idAttribute) {
        continue;
      }

      if (this.isEmptyModel) {
        continue;
      }

      for (const id of this._getCanonicalIds(idField, this.toJSON())) {
        CanonicalModelCache.getOrInsert(CanonicalModel, id).removeSubscribersFromCollection(
          CollectionClass,
          this,
        );
      }
    }
  }

  /**
   * This gets called when a model's attributes are set (except when the update came from a
   * canonical model). It does two things for each subscription:
   *
   * 1. If the canonical ids have changed from what they were in `prevAttrs` (ie, an `updated_by.id`
   *    field gets reassigned, or an entry is added to or removed from an array of ids), it
   *    unsubscribes this model from canonical models whose ids were removed and subscribes it to
   *    canonical models whose ids were added.
   * 2. Pushes the update to each canonical model via the `toSource` function, if it exists.
   */
  _updateSubscriptions(
    attrs: Partial<T> = {},
    options: SetOptions = {},
    prevAttrs?: Partial<T>,
  ): void {
    const subscriptions = this._getSubscriptions();
    const idAttribute = (this.constructor as typeof Model).idAttribute;

    if (this.isEmptyModel) {
      return;
    }

    for (const {
      Model: CanonicalModel,
      idField = idAttribute,
      toSource,
      fromSource,
    } of subscriptions) {
      const ids = this._getCanonicalIds(idField, this.toJSON(), attrs);

      if (prevAttrs) {
        const prevIds = this._getCanonicalIds(idField, prevAttrs);

        for (const prevId of prevIds) {
          if (!ids.includes(prevId)) {
            CanonicalModelCache.getOrInsert(CanonicalModel, prevId).removeSubscription(
              this,
              prevId,
            );
          }
        }

        for (const id of ids) {
          if (!prevIds.includes(id)) {
            this._subscribeToCanonicalModel(CanonicalModel, id, fromSource);
          }
        }
      }

      if (toSource) {
        for (const id of ids) {
          const canonicalModel = CanonicalModelCache.getOrInsert(CanonicalModel, id);

          canonicalModel.set(
            toSource({ ...this.attributes, ...attrs }, canonicalModel.toJSON(), id),
            this as Model,
            options,
          );
        }
      }
    }
  }

  _invalidateRelated() {
    const keys = [
      ...(this.constructor as typeof Model).invalidates,
      ...((this.collection?.constructor as typeof Collection)?.invalidates ?? []),
    ];

    if (keys.length) {
      // Defer so that any refetch() calls made by user code in the same .then()
      // chain can still find the model in the cache before we remove it.
      window.setTimeout(() => invalidate(keys), 0);
    }
  }

  _getSubscriptions() {
    const { subscriptions, idAttribute, CanonicalModel } = this.constructor as typeof Model;

    return [
      ...(CanonicalModel ?
        [
          {
            Model: CanonicalModel,
            idField: idAttribute,
            toSource: (attrs: Partial<Record<string, any>>) => attrs,
            fromSource: (attrs: Partial<Record<string, any>>) => attrs,
          },
        ]
      : []),
      ...(subscriptions || []),
    ];
  }

  /**
   * Returns the deduped list of canonical model ids for a subscription's idField, whether it is a
   * (possibly nested) field name or a function. Takes one or more attribute objects and returns the
   * ids from the first one that has any, ie to fall back to attributes not yet set on the model.
   */
  _getCanonicalIds(
    idField: NonNullable<CanonicalModelSubscription["idField"]>,
    ...attrsList: Partial<T>[]
  ): CanonicalId[] {
    for (const attrs of attrsList) {
      // there are no ids to find in empty attributes (ie, the previous attributes of a new model),
      // and skipping them means idField functions aren't called with an empty object
      if (!attrs || !Object.keys(attrs).length) {
        continue;
      }

      const value = typeof idField === "function" ? idField(attrs) : getNestedValue(attrs, idField);
      const ids = [...new Set([value].flat().filter(Boolean) as CanonicalId[])];

      if (ids.length) {
        return ids;
      }
    }

    return [];
  }
}

// mix in events to the model
Object.assign(Model.prototype, Events);
