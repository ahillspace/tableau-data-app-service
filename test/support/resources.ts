/** Own each fixture resource as soon as it opens, including during partial setup. */
export async function fixtureSetup<T>(setup: (resources: AsyncDisposableStack) => Promise<T>) {
  const resources = new AsyncDisposableStack();
  try {
    return await setup(resources);
  } catch (error) {
    try {
      await resources.disposeAsync();
    } catch (cleanupError) {
      throw new AggregateError([error, cleanupError], "Fixture setup and cleanup failed", {
        cause: error,
      });
    }
    throw error;
  }
}
