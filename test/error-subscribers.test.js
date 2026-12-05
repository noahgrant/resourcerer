import ErrorSubscribers from "../lib/error-subscribers";
import ModelCache from "../lib/model-cache";
import { vi } from "vitest";

describe("ErrorSubscribers", () => {
  const componentA = {};
  const componentB = {};
  let callbackA;
  let callbackB;

  beforeEach(() => {
    callbackA = vi.fn();
    callbackB = vi.fn();
  });

  afterEach(() => {
    ErrorSubscribers.__removeAll__();
  });

  it("notifies all components subscribed to a cache key", () => {
    ErrorSubscribers.add("todos", componentA, callbackA);
    ErrorSubscribers.add("todos", componentB, callbackB);
    ErrorSubscribers.notify("todos");

    expect(callbackA).toHaveBeenCalledOnce();
    expect(callbackB).toHaveBeenCalledOnce();
  });

  it("does not notify components subscribed to other cache keys", () => {
    ErrorSubscribers.add("todos", componentA, callbackA);
    ErrorSubscribers.add("users", componentB, callbackB);
    ErrorSubscribers.notify("todos");

    expect(callbackA).toHaveBeenCalledOnce();
    expect(callbackB).not.toHaveBeenCalled();
  });

  it("removes a component from a single cache key", () => {
    ErrorSubscribers.add("todos", componentA, callbackA);
    ErrorSubscribers.add("users", componentA, callbackB);
    ErrorSubscribers.remove(componentA, "todos");
    ErrorSubscribers.notify("todos");
    ErrorSubscribers.notify("users");

    expect(callbackA).not.toHaveBeenCalled();
    expect(callbackB).toHaveBeenCalledOnce();
  });

  it("removes a component from all cache keys if none is passed", () => {
    ErrorSubscribers.add("todos", componentA, callbackA);
    ErrorSubscribers.add("users", componentA, callbackB);
    ErrorSubscribers.remove(componentA);
    ErrorSubscribers.notify("todos");
    ErrorSubscribers.notify("users");

    expect(callbackA).not.toHaveBeenCalled();
    expect(callbackB).not.toHaveBeenCalled();
  });

  it("treats an empty-string cache key as a single cache key", () => {
    ErrorSubscribers.add("todos", componentA, callbackA);
    ErrorSubscribers.remove(componentA, "");
    ErrorSubscribers.notify("todos");

    expect(callbackA).toHaveBeenCalledOnce();
  });

  it("is cleared when the model cache is cleared", () => {
    ErrorSubscribers.add("todos", componentA, callbackA);
    ModelCache.__removeAll__();
    ErrorSubscribers.notify("todos");

    expect(callbackA).not.toHaveBeenCalled();
  });
});
