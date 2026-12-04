#!/usr/bin/env node
// SPDX-License-Identifier: MIT
// Executable entry for `packages/cli`. The implementation is the type-stripped
// TypeScript module; this wrapper exists so the package's `bin` contract keeps
// a real shebang. The SEA packager bundles the implementation directly, where a
// shebang would no longer be the first line of the bundle.
import "../src/sure-mail.ts";
