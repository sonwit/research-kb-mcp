// Tests must never use the network. All HTTP goes through an injected fetch with recorded/synthetic responses.
globalThis.fetch = (async (input: unknown) => {
  throw new Error(`Network access is disabled in tests (attempted ${String(input)})`);
}) as typeof fetch;
