export function createRequestTracker(handler, onError) {
  const active = new Set();
  return {
    handle(request, response) {
      const task = Promise.resolve()
        .then(() => handler(request, response))
        .catch((error) => onError(error, request, response));
      active.add(task);
      task.then(() => active.delete(task), () => active.delete(task));
    },
    async drain() {
      await Promise.allSettled([...active]);
    }
  };
}
