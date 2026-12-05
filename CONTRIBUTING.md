# Contributing to BASA Web

Thank you for contributing to BASA 2.0 Web. Follow these guidelines to keep contributions clean and well-tested.

## Development Setup
- **Node.js**: 20.19+ or 22+ (npm 10+)
- No JDK, Android SDK, Go toolchain, or Chrome extension is required.

## Install & Run Locally
```bash
npm install
npm run db:init
npm run dev
```

## Verification Before Opening a PR
```bash
npm run typecheck
npm test
npm run build
```

All TypeScript workspaces (`@basa/shared`, `@basa/app`, `@basa/server`), Vitest unit tests, and Node backend integration tests must pass with zero warnings/errors. Never commit `.env` files, database files (`*.db`), uploaded media (`server/uploads/`), or API secrets.
