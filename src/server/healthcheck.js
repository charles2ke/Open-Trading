export function createHealthCheck({ databaseConfigured, isInitialized, dataStorePromise, onPingFailure }) {
  return async function healthCheck() {
    if (!databaseConfigured) return { statusCode: 200, body: { status: "ok" } };
    if (!isInitialized()) return { statusCode: 503, body: { status: "unavailable" } };

    const dataStore = await dataStorePromise.catch(() => null);
    if (!dataStore) return { statusCode: 503, body: { status: "unavailable" } };

    try {
      await dataStore.check();
      return { statusCode: 200, body: { status: "ok" } };
    } catch (error) {
      onPingFailure(error);
      return { statusCode: 503, body: { status: "unavailable" } };
    }
  };
}
