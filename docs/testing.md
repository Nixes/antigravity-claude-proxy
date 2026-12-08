# Testing

## Unit tests (no server, no accounts)

Unit tests are [vitest](https://vitest.dev) files next to the code (`src/**/*.test.ts`):

```bash
npm run test:unit          # run once
npm run test:unit:watch    # watch mode
npx vitest run src/agy     # one folder or file
```

The agy backend tests (`src/agy/*.test.ts`) start their own server and use a fake `agy` (`tests/helpers/fake-agy.mjs`), so they need neither a running server nor a Google account. The fake is a POSIX script: on Windows the cases that need it are skipped.

## Live integration tests (require a server with real accounts)

```bash
# Start server in one terminal
npm start

# Run tests in another terminal
npm test        # unit tests, then the live tests in tests/
```

Tests that call a server use port 8080; set `TEST_PORT` to point them at another one.

Individual tests:

```bash
npm run test:signatures    # Thinking signatures
npm run test:multiturn     # Multi-turn with tools
npm run test:streaming     # Streaming SSE events
npm run test:interleaved   # Interleaved thinking
npm run test:images        # Image processing
npm run test:caching       # Prompt caching
npm run test:cache-control # Cache control field stripping
```
