// MergeGrade measurement script, version 2. Run by .github/workflows/mergegrade.yml.
//
// Measures test coverage and runs the type checker for each language the repository has:
// TypeScript and JavaScript (vitest or jest; `tsc --noEmit`) and Python (pytest under
// coverage.py; pyright). It writes the numbers to .mergegrade-result.json for the workflow's
// upload step. Only numbers and statuses go into that file: no code, no test names, no output.
// It always exits 0, so MergeGrade never fails your CI.
//
// The measuring logic takes a `system` object (files, commands, environment), so it can be
// tested without running anything; the bottom of the file wires in the real one.
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { pathToFileURL } from "node:url";

const VERSION = "2";
const OUT = ".mergegrade-result.json";
const COVERAGE_DIR = ".mergegrade-coverage";
const PY_COVERAGE = ".mergegrade-coverage-py.json";
const COVERAGE_TIMEOUT_MS = 15 * 60 * 1000;
const TYPECHECK_TIMEOUT_MS = 5 * 60 * 1000;
const INSTALL_TIMEOUT_MS = 3 * 60 * 1000;
const JS_SOURCE = /\.(ts|tsx|js|jsx|mjs|cjs)$/;
const JS_TEST = /(^|\/)__tests__\/.+\.(ts|tsx|js|jsx|mjs|cjs)$|\.(test|spec)\.(ts|tsx|js|jsx|mjs|cjs)$/;
const PY_SOURCE = /\.py$/;
const PY_TEST = /(^|\/)test_[^/]*\.py$|_test\.py$/;
const SKIPPED_DIR = /(^|\/)(node_modules|dist|build|out|coverage|vendor|venv|site-packages)(\/|$)|(^|\/)\.[^/]+(\/|$)/;
/** Left out of Python coverage when the project has no coverage settings of its own. */
const PY_OMIT = "*/tests/*,*/test_*.py,*_test.py,*/conftest.py,.venv/*,venv/*";

/**
 * @typedef {{ status: number | null, stdout: string, error?: Error }} CommandResult
 * @typedef {object} System
 * @property {(file: string) => any} readJson parsed JSON, or null when missing or invalid
 * @property {(file: string) => string | null} readText
 * @property {(file: string) => boolean} exists
 * @property {(dir: string) => void} removeDir
 * @property {(command: string, args: string[], timeoutMs: number) => CommandResult} run
 * @property {() => string[] | null} trackedFiles the repository's files, or null without git
 * @property {Record<string, string | undefined>} env
 * @typedef {{ covered: number, total: number }} Count
 * @typedef {{ status: string, lines?: Count | null, branches?: Count | null, passed?: boolean | null }} Coverage
 * @typedef {{ tool: string, status: string, errors: number | null }} Typecheck
 */

/** The same rules MergeGrade's analyzer uses: a unit runner wins over an e2e one. */
export function detectRunner(pkg) {
  const deps = Object.assign({}, pkg.dependencies, pkg.devDependencies);
  const script = String((pkg.scripts && pkg.scripts.test) || "");
  const uses = (name, inScript) => name in deps || inScript.test(script);
  if (uses("vitest", /\bvitest\b/)) return "vitest";
  if (uses("jest", /\bjest\b/)) return "jest";
  if (/node\s+(--[\w-]+\s+)*--test\b/.test(script)) return "node:test";
  if (/\bbun\s+test\b/.test(script)) return "bun";
  if (uses("mocha", /\bmocha\b/)) return "mocha";
  if (uses("@playwright/test", /\bplaywright\b/) || uses("cypress", /\bcypress\b/)) return "e2e";
  return null;
}

/** Tracked files by kind, outside dependencies and dot-directories. @param {string[] | null} files */
export function fileFacts(files) {
  if (files === null) return null;
  const kept = files.filter((f) => !SKIPPED_DIR.test(f));
  const count = (re) => kept.filter((f) => re.test(f)).length;
  const jsTests = count(JS_TEST);
  const pyTests = count(PY_TEST);
  return { jsTests, pyTests, jsSources: count(JS_SOURCE) - jsTests, pySources: count(PY_SOURCE) - pyTests };
}

/** A percentage from a count, to two decimals. @param {Count | null | undefined} c */
const pct = (c) => (c && c.total > 0 ? Math.round((10000 * c.covered) / c.total) / 100 : null);

/**
 * Coverage from vitest's or jest's json-summary report. A run that covered nothing reports
 * "Unknown" instead of a number; a run that died (timeout, missing binary) is "failed".
 * @param {any} summary
 * @param {CommandResult} result
 * @returns {Coverage}
 */
export function coverageFromSummary(summary, result) {
  const total = summary && summary.total;
  if (!total || typeof total.lines?.total !== "number" || !total.lines.total) return { status: result.error || result.status === null ? "failed" : "no_report" };
  const branches = total.branches && total.branches.total ? { covered: total.branches.covered, total: total.branches.total } : null;
  return { status: "ok", lines: { covered: total.lines.covered, total: total.lines.total }, branches };
}

/**
 * Coverage from coverage.py's JSON report. pytest exits 5 when it collected no tests.
 * @param {any} report
 * @param {CommandResult} result the pytest run
 * @returns {Coverage}
 */
export function coverageFromPython(report, result) {
  if (result.status === 5) return { status: "no_tests" };
  const t = report && report.totals;
  if (!t || typeof t.num_statements !== "number" || !t.num_statements) return { status: result.error || result.status === null ? "failed" : "no_report" };
  const branches = t.num_branches ? { covered: t.covered_branches, total: t.num_branches } : null;
  return { status: "ok", lines: { covered: t.covered_lines, total: t.num_statements }, branches };
}

/** The tsc result: TS error codes counted from its output. @param {CommandResult} result @returns {Typecheck} */
export function typecheckFromResult(result) {
  if (result.error || result.status === null) return { tool: "tsc", status: "error", errors: null };
  if (result.status === 0) return { tool: "tsc", status: "passed", errors: 0 };
  const errors = (String(result.stdout).match(/error TS\d+/g) || []).length;
  return errors ? { tool: "tsc", status: "failed", errors } : { tool: "tsc", status: "error", errors: null };
}

/** pyright --outputjson: exit 0 clean, 1 with errors, anything else did not run. @param {CommandResult} result @returns {Typecheck} */
export function typecheckFromPyright(result) {
  if (result.error || (result.status !== 0 && result.status !== 1)) return { tool: "pyright", status: "error", errors: null };
  let errors = null;
  try {
    errors = JSON.parse(result.stdout).summary.errorCount;
  } catch {
    // No JSON: pyright did not get as far as checking.
  }
  if (typeof errors !== "number") return { tool: "pyright", status: "error", errors: null };
  return errors === 0 ? { tool: "pyright", status: "passed", errors: 0 } : { tool: "pyright", status: "failed", errors };
}

/**
 * vitest measures coverage through a provider package; without one, add the provider that
 * matches the installed vitest, for this run only.
 * @param {System} sys
 */
function ensureVitestCoverage(sys) {
  if (sys.exists("node_modules/@vitest/coverage-v8") || sys.exists("node_modules/@vitest/coverage-istanbul")) return;
  const vitest = sys.readJson("node_modules/vitest/package.json");
  if (!vitest || !vitest.version) return;
  const spec = "@vitest/coverage-v8@" + vitest.version;
  if (sys.exists("pnpm-lock.yaml")) sys.run("pnpm", ["add", "-D", ...(sys.exists("pnpm-workspace.yaml") ? ["-w"] : []), spec], COVERAGE_TIMEOUT_MS);
  else if (sys.exists("yarn.lock")) sys.run("yarn", ["add", "-D", spec], COVERAGE_TIMEOUT_MS);
  else sys.run("npm", ["install", "--no-save", "--no-audit", "--no-fund", spec], COVERAGE_TIMEOUT_MS);
}

/** @param {System} sys @param {"vitest" | "jest"} runner */
function coverageCommand(sys, runner) {
  if (runner === "jest") return ["--no-install", "jest", "--ci", "--coverage", "--coverageReporters=json-summary", "--coverageDirectory=" + COVERAGE_DIR];
  ensureVitestCoverage(sys);
  const options = ["enabled=true", "reporter=json-summary", "reportsDirectory=" + COVERAGE_DIR, "reportOnFailure=true"];
  return ["--no-install", "vitest", "run", ...options.map((o) => "--coverage." + o)];
}

/** @param {System} sys @param {string | null} runner @param {number} tests @returns {Coverage} */
export function jsCoverage(sys, runner, tests) {
  if (tests === 0) return { status: "no_tests" };
  if (!runner) return { status: "no_runner" };
  if (runner !== "vitest" && runner !== "jest") return { status: "unsupported_runner" };
  sys.removeDir(COVERAGE_DIR);
  const result = sys.run("npx", coverageCommand(sys, runner), COVERAGE_TIMEOUT_MS);
  return { ...coverageFromSummary(sys.readJson(COVERAGE_DIR + "/coverage-summary.json"), result), passed: result.status === 0 };
}

/** The project's virtual environment (uv, Poetry and Pipenv put it in .venv), else the
 *  Python actions/setup-python installed. @param {System} sys */
const pythonOf = (sys) => (sys.exists(".venv/bin/python") ? ".venv/bin/python" : "python");

/** Makes `module` importable in the project's Python, for this run only: pip, or uv for a
 *  uv environment, which has no pip. @param {System} sys @param {string} py */
function ensurePythonModule(sys, py, module) {
  if (sys.run(py, ["-c", "import " + module], INSTALL_TIMEOUT_MS).status === 0) return;
  if (sys.run(py, ["-m", "pip", "install", "--quiet", module], INSTALL_TIMEOUT_MS).status === 0) return;
  sys.run("uv", ["pip", "install", "--quiet", "--python", py, module], INSTALL_TIMEOUT_MS);
}

/** Whether the project configures coverage.py itself; then its settings decide what counts. @param {System} sys */
function hasCoverageConfig(sys) {
  if (sys.exists(".coveragerc")) return true;
  const mentions = (file, marker) => (sys.readText(file) || "").includes(marker);
  return mentions("pyproject.toml", "[tool.coverage") || mentions("setup.cfg", "[coverage:") || mentions("tox.ini", "[coverage:");
}

/** pytest under coverage.py with branch coverage. Unittest-style tests run under pytest too.
 * @param {System} sys @param {number} tests @returns {Coverage} */
export function pythonCoverage(sys, tests) {
  if (tests === 0) return { status: "no_tests" };
  const py = pythonOf(sys);
  ensurePythonModule(sys, py, "pytest");
  ensurePythonModule(sys, py, "coverage");
  const scope = hasCoverageConfig(sys) ? [] : ["--source=.", "--omit=" + PY_OMIT];
  const result = sys.run(py, ["-m", "coverage", "run", "--branch", ...scope, "-m", "pytest"], COVERAGE_TIMEOUT_MS);
  sys.run(py, ["-m", "coverage", "json", "-o", PY_COVERAGE], COVERAGE_TIMEOUT_MS);
  return { ...coverageFromPython(sys.readJson(PY_COVERAGE), result), passed: result.status === 0 };
}

/** Problems in the order they are reported when no language could be measured. */
const PROBLEMS = ["failed", "no_report", "unsupported_runner", "no_runner", "no_tests"];

/**
 * One coverage for the repository: the measured languages' counts added together. When none
 * was measured, the first problem in PROBLEMS order.
 * @param {Coverage[]} parts
 */
export function combineCoverage(parts) {
  const ok = parts.filter((p) => p.status === "ok");
  const ran = parts.filter((p) => typeof p.passed === "boolean");
  const testsPassed = ran.length ? ran.every((p) => p.passed) : null;
  if (!ok.length) return { coverage: { status: PROBLEMS.find((s) => parts.some((p) => p.status === s)) || "no_tests" }, testsPassed };
  const add = (key) => {
    const counts = ok.map((p) => p[key]).filter(Boolean);
    return counts.length ? counts.reduce((a, c) => ({ covered: a.covered + c.covered, total: a.total + c.total }), { covered: 0, total: 0 }) : null;
  };
  return { coverage: { status: "ok", lines: pct(add("lines")), branches: pct(add("branches")) }, testsPassed };
}

/** tsc from the project's own TypeScript when installed, else TypeScript 5 from npm. @param {System} sys @returns {Typecheck} */
export function typecheck(sys) {
  const config = sys.exists("tsconfig.json") ? "tsconfig.json" : sys.exists("jsconfig.json") ? "jsconfig.json" : null;
  if (!config) return { tool: "tsc", status: "no_config", errors: null };
  const local = "node_modules/typescript/bin/tsc";
  const result = sys.exists(local)
    ? sys.run("node", [local, "--noEmit", "-p", config], TYPECHECK_TIMEOUT_MS)
    : sys.run("npx", ["-y", "-p", "typescript@5", "tsc", "--noEmit", "-p", config], TYPECHECK_TIMEOUT_MS);
  return typecheckFromResult(result);
}

/** pyright with the project's own settings, against the project's Python. @param {System} sys @returns {Typecheck} */
export function pyright(sys) {
  const py = pythonOf(sys);
  const args = ["-y", "pyright@1", "--outputjson", ...(py === "python" ? [] : ["--pythonpath", py])];
  return typecheckFromPyright(sys.run("npx", args, TYPECHECK_TIMEOUT_MS));
}

/**
 * One typecheck for the repository. A tool without a config does not count when another
 * ran; errors add up across tools.
 * @param {Typecheck[]} parts
 */
export function combineTypecheck(parts) {
  const ran = parts.filter((p) => p.status !== "no_config");
  if (!ran.length) return { tool: parts.map((p) => p.tool).join("+") || null, status: "no_config", errors: null };
  const tool = ran.map((p) => p.tool).join("+");
  const failed = ran.filter((p) => p.status === "failed");
  if (failed.length) return { tool, status: "failed", errors: failed.reduce((n, p) => n + (p.errors || 0), 0) };
  if (ran.some((p) => p.status === "error")) return { tool, status: "error", errors: null };
  return { tool, status: "passed", errors: 0 };
}

/** Whether the repository is a Python project: Python files, or a Python manifest. @param {System} sys */
function isPython(sys, facts) {
  if (facts && facts.pySources + facts.pyTests > 0) return true;
  return ["pyproject.toml", "requirements.txt", "setup.py", "setup.cfg", "Pipfile"].some((f) => sys.exists(f));
}

/** The result the upload step sends. @param {System} sys */
export function measure(sys) {
  const facts = fileFacts(sys.trackedFiles());
  const js = sys.exists("package.json") || (facts !== null && facts.jsSources + facts.jsTests > 0);
  const python = isPython(sys, facts);
  const jsRunner = js ? detectRunner(sys.readJson("package.json") || {}) : null;
  const runner = [jsRunner, python ? "pytest" : null].filter(Boolean).join("+") || null;
  const coverages = [...(js ? [jsCoverage(sys, jsRunner, facts ? facts.jsTests : 1)] : []), ...(python ? [pythonCoverage(sys, facts ? facts.pyTests : 1)] : [])];
  const typechecks = [...(js ? [typecheck(sys)] : []), ...(python ? [pyright(sys)] : [])];
  const pr = Number(sys.env.PR_NUMBER);
  return {
    version: VERSION,
    sha: sys.env.HEAD_SHA || undefined,
    pr: Number.isInteger(pr) && pr > 0 ? pr : null,
    install: sys.env.INSTALL_OUTCOME || null,
    pythonInstall: sys.env.PY_INSTALL_OUTCOME || null,
    runner,
    testFiles: facts === null ? null : facts.jsTests + facts.pyTests,
    ...combineCoverage(coverages),
    typecheck: combineTypecheck(typechecks),
  };
}

/** @type {System} */
const realSystem = {
  readJson(file) {
    try {
      return JSON.parse(readFileSync(file, "utf8"));
    } catch {
      return null; // missing or not JSON: callers treat both as absent
    }
  },
  readText(file) {
    try {
      return readFileSync(file, "utf8");
    } catch {
      return null; // missing: callers treat it as absent
    }
  },
  exists: existsSync,
  removeDir: (dir) => rmSync(dir, { recursive: true, force: true }),
  run(command, args, timeout) {
    // Output goes to the workflow log; only exit statuses and error counts are kept.
    console.log("$ " + [command, ...args].join(" "));
    const result = spawnSync(command, args, { encoding: "utf8", timeout, maxBuffer: 64 * 1024 * 1024, stdio: ["ignore", "pipe", "pipe"] });
    process.stdout.write(result.stdout || "");
    process.stderr.write(result.stderr || "");
    return { status: result.status, stdout: result.stdout || "", error: result.error };
  },
  trackedFiles() {
    const result = spawnSync("git", ["ls-files"], { encoding: "utf8", maxBuffer: 256 * 1024 * 1024 });
    return result.status === 0 ? result.stdout.split("\n") : null;
  },
  env: process.env,
};

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const result = measure(realSystem);
    writeFileSync(OUT, JSON.stringify(result, null, 2) + "\n");
    console.log("MergeGrade result: " + JSON.stringify(result));
  } catch (err) {
    // Never fail the user's CI: report and leave no result, so nothing is uploaded.
    console.log("::warning::MergeGrade could not measure this commit: " + (err instanceof Error ? err.message : String(err)));
  }
}
