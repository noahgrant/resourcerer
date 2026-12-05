type Component = NonNullable<unknown>;

// errored resources never make it into the model cache, so there are no model listeners to notify
// when we want to retry them. instead, components that have errored for a cache key subscribe here
// so that a refetch from any one of them can put all of them back into a loading state together.
const errorSubscribers = new Map<string, Map<Component, () => void>>();

const ErrorSubscribers = {
  add(cacheKey: string, component: Component, callback: () => void) {
    if (!errorSubscribers.has(cacheKey)) {
      errorSubscribers.set(cacheKey, new Map());
    }

    errorSubscribers.get(cacheKey)!.set(component, callback);
  },

  /**
   * Removes a component's subscription from a single cache key, or from all cache keys if none is
   * passed.
   */
  remove(component: Component, cacheKey?: string) {
    // note that a cache key can be an empty string, for example the previous cache key of a
    // newly-added resource, so we can't check its truthiness here
    const keys = cacheKey !== undefined ? [cacheKey] : [...errorSubscribers.keys()];

    keys.forEach((key) => {
      errorSubscribers.get(key)?.delete(component);

      if (!errorSubscribers.get(key)?.size) {
        errorSubscribers.delete(key);
      }
    });
  },

  notify(cacheKey: string) {
    [...(errorSubscribers.get(cacheKey)?.values() || [])].forEach((callback) => callback());
  },

  // internal only
  __removeAll__() {
    errorSubscribers.clear();
  },
};

export default ErrorSubscribers;
