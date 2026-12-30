#!/usr/bin/env node

import { runCompilerCLI } from "../../objects/compiler-cli.mjs";
import { compileExecutable } from "../../factorization/executable.mjs";

await runCompilerCLI("ktvm", (object, options) => compileExecutable("ktvm", object, options));
