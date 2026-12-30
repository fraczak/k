#!/usr/bin/env node

import { runCompilerCLI } from "../../objects/compiler-cli.mjs";
import { compileExecutable } from "../../factorization/executable.mjs";

await runCompilerCLI("uvm", (object, options) => compileExecutable("uvm", object, options));
