#!/usr/bin/env node
// autolog.mjs — console-log statement insertion + management for Zed.
//
// Invoked by a Zed task (see tasks/tasks.json):
//   node autolog.mjs [--method=M] [--action=A] [--config=PATH] <file> <row> <col> [selected_text]
//
// row/col are 1-based (Zed task convention: task_inventory.rs does row + 1, col + 1).
//
// JS/TS/JSX/TSX use oxc-parser (Rust, the parser behind rolldown/prettier v3) for
// an AST with exact UTF-16 source ranges — precise value-under-cursor, enclosing
// function name, statement boundaries, and anonymous-function placement.
// Other languages use lightweight token heuristics.
//
// Actions:
//   insert (default) — insert after the statement on the cursor line, or wrap a selection.
//   comment/uncomment/delete/correct — whole-file log management.
//
// Methods: log, info, debug, warn, error, table, or any custom name (JS: console.<name>).
"use strict";

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { parseSync } from "oxc-parser";

const DEFAULT_CONFIG = {
  quote: '"',
  prefix: "🔍 ",
  suffix: "",
  delimiter: " → ",
  separator: " › ",
  includeFilename: true,
  includeLineNum: true,
  includeFunction: true,
  semicolon: true,
};

const STRIP_RE = /"(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'|`(?:[^`\\]|\\.)*`|\/\/[^\n]*|\/\*[\s\S]*?\*\//g;

// Tokens we never log when a heuristic cursor lands on them.
const SKIP = new Set([
  "const", "let", "var", "return", "await", "async", "if", "else", "for", "while",
  "function", "fn", "def", "func", "class", "export", "default", "new", "typeof",
  "import", "from", "print", "puts", "switch", "catch", "try", "finally", "with",
  "do", "in", "of", "match", "impl", "pub", "static", "public", "private", "protected",
]);

const JS_KEYWORDS = new Set(["if", "for", "while", "switch", "catch", "with", "do", "function", "return", "else"]);

// oxc (ESTree) node sets used by the AST path.
const FUNCTION_NODES = new Set(["FunctionDeclaration", "FunctionExpression", "ArrowFunctionExpression"]);
const CHAIN = new Set([
  "MemberExpression", "CallExpression", "NewExpression", "ChainExpression",
  "TSAsExpression", "TSNonNullExpression", "TSTypeAssertion", "TypeCastExpression", "ParenthesizedExpression",
]);
const STATEMENT_TYPES = new Set([
  "ExpressionStatement", "VariableDeclaration", "ReturnStatement", "ThrowStatement",
  "IfStatement", "ForStatement", "ForInStatement", "ForOfStatement", "WhileStatement",
  "DoWhileStatement", "SwitchStatement", "TryStatement", "FunctionDeclaration", "ClassDeclaration",
  "MethodDefinition", "PropertyDefinition", "LabeledStatement", "BreakStatement", "ContinueStatement",
  "DebuggerStatement", "WithStatement", "ImportDeclaration", "ExportNamedDeclaration",
  "ExportDefaultDeclaration", "EmptyStatement",
]);

const jsLog = (fn) => (m, v) => v ? `console.${fn}("${m}: ", ${v});` : `console.${fn}("${m}");`;

const LANGS = {
  js: {
    ast: true,
    ident: /[A-Za-z_$][\w$]*/,
    member: ".",
    default: "log",
    extensible: true,
    custom: (name) => (m, v) => v ? `console.${name}("${m}: ", ${v});` : `console.${name}("${m}");`,
    methods: {
      log: jsLog("log"), info: jsLog("info"), debug: jsLog("debug"),
      warn: jsLog("warn"), error: jsLog("error"),
      table: (_m, v) => v ? `console.table(${v});` : `console.log("${_m}");`,
    },
    fn: [
      /^\s*(?:export\s+(?:default\s+)?)?(?:async\s+)?function\s*\*?\s*([A-Za-z_$][\w$]*)/,
      /^\s*(?:export\s+)?(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*(?:async\s*)?(?:\([^)]*\)|[A-Za-z_$][\w$]*)\s*=>/,
    ],
    method: /^\s*(?:static\s+|async\s+|get\s+|set\s+|\*\s*)*([A-Za-z_$][\w$]*)\s*\([^)]*\)\s*\{/,
    class: /^\s*class\b/,
    val: [
      /(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=/,
      /return\s+([A-Za-z_$][\w$.]*(?:\([^)]*\))?)/,
      /await\s+([A-Za-z_$][\w$.]*(?:\([^)]*\))?)/,
      /([A-Za-z_$][\w$]*)\s*=[^=]/,
    ],
    comment: "//",
    logLine: /console\.(log|info|debug|warn|error|table)\s*\(/,
  },
  py: {
    ident: /[A-Za-z_]\w*/,
    member: ".",
    default: "log",
    methods: {
      log: (m, v) => v ? `print("${m}: ", ${v})` : `print("${m}")`,
      info: (m, v) => v ? `logging.info("${m}: ", ${v})` : `logging.info("${m}")`,
      debug: (m, v) => v ? `logging.debug("${m}: ", ${v})` : `logging.debug("${m}")`,
      warn: (m, v) => v ? `logging.warning("${m}: ", ${v})` : `logging.warning("${m}")`,
      error: (m, v) => v ? `logging.error("${m}: ", ${v})` : `logging.error("${m}")`,
      table: (m, v) => v ? `print("${m}: ", ${v})` : `print("${m}")`,
    },
    fn: [/^\s*(?:async\s+)?def\s+([A-Za-z_]\w*)\s*\(/],
    val: [/^\s*([A-Za-z_]\w*)\s*=/, /return\s+([^\s;]+)/],
    comment: "#",
    logLine: /(?:print\s*\(|logging\.(?:debug|info|warning|error)\s*\()/,
  },
  rs: {
    ident: /[A-Za-z_]\w*/,
    member: ".",
    default: "log",
    methods: {
      log: (m, v) => v ? `eprintln!("${m}: {:?}", ${v});` : `eprintln!("${m}");`,
      info: (m, v) => v ? `eprintln!("${m}: {:?}", ${v});` : `eprintln!("${m}");`,
      debug: (m, v) => v ? `dbg!(${v});` : `eprintln!("${m}");`,
      warn: (m, v) => v ? `eprintln!("${m}: {:?}", ${v});` : `eprintln!("${m}");`,
      error: (m, v) => v ? `eprintln!("${m}: {:?}", ${v});` : `eprintln!("${m}");`,
      table: (m, v) => v ? `dbg!(${v});` : `eprintln!("${m}");`,
    },
    fn: [/^\s*(?:pub(?:\([^)]*\))?\s+)?(?:async\s+)?(?:unsafe\s+)?(?:const\s+)?fn\s+([A-Za-z_]\w*)/],
    val: [/^\s*let\s+([A-Za-z_]\w*)\s*=/, /^\s*(?:let\s+mut\s+)?([A-Za-z_]\w*)\s*=[^=]/],
    comment: "//",
    logLine: /(?:eprintln!|println!|dbg!)\s*\(/,
  },
  go: {
    ident: /[A-Za-z_]\w*/,
    member: ".",
    default: "log",
    methods: {
      log: (m, v) => v ? `fmt.Println("${m}:", ${v})` : `fmt.Println("${m}")`,
      info: (m, v) => v ? `fmt.Println("${m}:", ${v})` : `fmt.Println("${m}")`,
      debug: (m, v) => v ? `fmt.Println("${m}:", ${v})` : `fmt.Println("${m}")`,
      warn: (m, v) => v ? `fmt.Println("${m}:", ${v})` : `fmt.Println("${m}")`,
      error: (m, v) => v ? `fmt.Println("${m}:", ${v})` : `fmt.Println("${m}")`,
      table: (m, v) => v ? `fmt.Println("${m}:", ${v})` : `fmt.Println("${m}")`,
    },
    fn: [/^\s*func\s+(?:\([^)]*\)\s+)?([A-Za-z_]\w*)\s*\(/],
    val: [/^\s*([A-Za-z_]\w*)\s*:?=/],
    comment: "//",
    logLine: /fmt\.Print/,
  },
  rb: {
    ident: /[A-Za-z_]\w*/,
    member: ".",
    default: "log",
    methods: {
      log: (m, v) => v ? `puts "${m}: #{${v}}"` : `puts "${m}"`,
      info: (m, v) => v ? `puts "${m}: #{${v}}"` : `puts "${m}"`,
      debug: (m, v) => v ? `pp ${v}` : `puts "${m}"`,
      warn: (m, v) => v ? `warn "${m}: #{${v}}"` : `warn "${m}"`,
      error: (m, v) => v ? `warn "${m}: #{${v}}"` : `warn "${m}"`,
      table: (m, v) => v ? `pp ${v}` : `puts "${m}"`,
    },
    fn: [/^\s*def\s+(?:self\.)?([A-Za-z_]\w*)/],
    val: [/^\s*([A-Za-z_]\w*)\s*=/],
    comment: "#",
    logLine: /(?:puts|pp|warn)\b/,
  },
  php: {
    ident: /\$[A-Za-z_]\w*|[A-Za-z_]\w*/,
    member: "->",
    default: "log",
    methods: {
      log: (m, v) => v ? `var_dump(${v}); // ${m}` : `error_log("${m}");`,
      info: (m, v) => v ? `print_r(${v}); // ${m}` : `error_log("${m}");`,
      debug: (m, v) => v ? `error_log(print_r(${v}, true));` : `error_log("${m}");`,
      warn: (m, v) => v ? `print_r(${v}); // ${m}` : `error_log("${m}");`,
      error: (m, v) => v ? `error_log("${m}: " . print_r(${v}, true));` : `error_log("${m}");`,
      table: (m, v) => v ? `var_dump(${v}); // ${m}` : `error_log("${m}");`,
    },
    fn: [/^\s*(?:(?:public|private|protected|static)\s+)*function\s+([A-Za-z_]\w*)\s*\(/],
    val: [/^\s*(\$[A-Za-z_]\w*)\s*=/],
    comment: "//",
    logLine: /(?:var_dump|print_r|error_log)\s*\(/,
  },
  java: {
    ident: /[A-Za-z_]\w*/,
    member: ".",
    default: "log",
    methods: {
      log: (m, v) => v ? `System.out.println("${m}: " + ${v});` : `System.out.println("${m}");`,
      info: (m, v) => v ? `System.out.println("${m}: " + ${v});` : `System.out.println("${m}");`,
      debug: (m, v) => v ? `System.out.println("${m}: " + ${v});` : `System.out.println("${m}");`,
      warn: (m, v) => v ? `System.err.println("${m}: " + ${v});` : `System.err.println("${m}");`,
      error: (m, v) => v ? `System.err.println("${m}: " + ${v});` : `System.err.println("${m}");`,
      table: (m, v) => v ? `System.out.println("${m}: " + ${v});` : `System.out.println("${m}");`,
    },
    fn: [/^\s*(?:public|private|protected|static|final|abstract|synchronized)\s+[\w<>,\[\]\.\s]+\s+([A-Za-z_]\w*)\s*\([^;]*\)\s*(?:\{|throws)/],
    val: [/^\s*(?:[\w<>\[\]]+\s+)?([A-Za-z_]\w*)\s*=[^=]/],
    comment: "//",
    logLine: /System\.(?:out|err)\.print/,
  },

  zig: {
    ident: /[A-Za-z_]\w*/,
    member: ".",
    default: "log",
    methods: {
      log: (m, v) => v ? `std.debug.print("${m}: {any}\\n", .{ ${v} });` : `std.debug.print("${m}\\n", .{});`,
      info: (m, v) => v ? `std.debug.print("${m}: {any}\\n", .{ ${v} });` : `std.debug.print("${m}\\n", .{});`,
      debug: (m, v) => v ? `std.debug.print("${m}: {any}\\n", .{ ${v} });` : `std.debug.print("${m}\\n", .{});`,
      warn: (m, v) => v ? `std.log.warn("${m}: {any}", .{ ${v} });` : `std.log.warn("${m}", .{});`,
      error: (m, v) => v ? `std.log.err("${m}: {any}", .{ ${v} });` : `std.log.err("${m}", .{});`,
      table: (m, v) => v ? `std.debug.print("${m}: {any}\\n", .{ ${v} });` : `std.debug.print("${m}\\n", .{});`,
    },
    fn: [/^\s*(?:pub\s+)?fn\s+([A-Za-z_]\w*)\s*\(/],
    val: [/^\s*(?:const|var)\s+([A-Za-z_]\w*)\s*=/],
    comment: "//",
    logLine: /std\.(?:debug\.print|log\.\w+)\s*\(/,
  },
  c: {
    ident: /[A-Za-z_]\w*/,
    member: ".",
    default: "log",
    methods: {
      log: (m, v) => v ? `fprintf(stderr, "${m}: %d\\n", ${v});` : `fprintf(stderr, "${m}\\n");`,
      info: (m, v) => v ? `fprintf(stderr, "${m}: %d\\n", ${v});` : `fprintf(stderr, "${m}\\n");`,
      debug: (m, v) => v ? `fprintf(stderr, "${m}: %d\\n", ${v});` : `fprintf(stderr, "${m}\\n");`,
      warn: (m, v) => v ? `fprintf(stderr, "${m}: %d\\n", ${v});` : `fprintf(stderr, "${m}\\n");`,
      error: (m, v) => v ? `fprintf(stderr, "${m}: %d\\n", ${v});` : `fprintf(stderr, "${m}\\n");`,
      table: (m, v) => v ? `fprintf(stderr, "${m}: %d\\n", ${v});` : `fprintf(stderr, "${m}\\n");`,
    },
    fn: [/^\s*(?:static\s+|inline\s+)?[\w\s\*]+?\s([A-Za-z_]\w*)\s*\([^;]*\)\s*\{/],
    val: [/^\s*([A-Za-z_]\w*)\s*=[^=]/],
    comment: "//",
    logLine: /(?:fprintf\s*\(\s*stderr|printf)\s*\(/,
  },
  cpp: {
    ident: /[A-Za-z_]\w*/,
    member: ".",
    default: "log",
    methods: {
      log: (m, v) => v ? `std::cerr << "${m}: " << ${v} << std::endl;` : `std::cerr << "${m}" << std::endl;`,
      info: (m, v) => v ? `std::cerr << "${m}: " << ${v} << std::endl;` : `std::cerr << "${m}" << std::endl;`,
      debug: (m, v) => v ? `std::cerr << "${m}: " << ${v} << std::endl;` : `std::cerr << "${m}" << std::endl;`,
      warn: (m, v) => v ? `std::cerr << "${m}: " << ${v} << std::endl;` : `std::cerr << "${m}" << std::endl;`,
      error: (m, v) => v ? `std::cerr << "${m}: " << ${v} << std::endl;` : `std::cerr << "${m}" << std::endl;`,
      table: (m, v) => v ? `std::cerr << "${m}: " << ${v} << std::endl;` : `std::cerr << "${m}" << std::endl;`,
    },
    fn: [/^\s*(?:[\w:<>]+\s+)+([A-Za-z_]\w*)\s*\([^;]*\)\s*\{/],
    val: [/^\s*(?:auto|[\w:<>]+)\s+([A-Za-z_]\w*)\s*=[^=]/],
    comment: "//",
    logLine: /std::(?:cerr|cout|clog)\s*<</,
  },
  csharp: {
    ident: /[A-Za-z_]\w*/,
    member: ".",
    default: "log",
    methods: {
      log: (m, v) => v ? `Console.WriteLine($"${m}: {${v}}");` : `Console.WriteLine($"${m}");`,
      info: (m, v) => v ? `Console.WriteLine($"${m}: {${v}}");` : `Console.WriteLine($"${m}");`,
      debug: (m, v) => v ? `System.Diagnostics.Debug.WriteLine($"${m}: {${v}}");` : `System.Diagnostics.Debug.WriteLine($"${m}");`,
      warn: (m, v) => v ? `Console.WriteLine($"${m}: {${v}}");` : `Console.WriteLine($"${m}");`,
      error: (m, v) => v ? `Console.Error.WriteLine($"${m}: {${v}}");` : `Console.Error.WriteLine($"${m}");`,
      table: (m, v) => v ? `Console.WriteLine($"${m}: {${v}}");` : `Console.WriteLine($"${m}");`,
    },
    fn: [/^\s*(?:public|private|protected|internal|static|async|\s)+[\w<>\[\],\s]+\s+([A-Za-z_]\w*)\s*\(/],
    val: [/^\s*(?:var|[A-Za-z_][\w<>\[\],\s]*)\s+([A-Za-z_]\w*)\s*=[^=]/],
    comment: "//",
    logLine: /Console\.(?:WriteLine|Error)/,
  },
  swift: {
    ident: /[A-Za-z_]\w*/,
    member: ".",
    default: "log",
    methods: {
      log: (m, v) => v ? `print("${m}: \\(${v})")` : `print("${m}")`,
      info: (m, v) => v ? `print("${m}: \\(${v})")` : `print("${m}")`,
      debug: (m, v) => v ? `print("${m}: \\(${v})")` : `print("${m}")`,
      warn: (m, v) => v ? `print("${m}: \\(${v})")` : `print("${m}")`,
      error: (m, v) => v ? `print("${m}: \\(${v})")` : `print("${m}")`,
      table: (m, v) => v ? `dump(${v})` : `print("${m}")`,
    },
    fn: [/^\s*func\s+([A-Za-z_]\w*)\s*\(/],
    val: [/^\s*(?:let|var)\s+([A-Za-z_]\w*)\s*=/],
    comment: "//",
    logLine: /(?:print|dump)\s*\(/,
  },
  kotlin: {
    ident: /[A-Za-z_]\w*/,
    member: ".",
    default: "log",
    methods: {
      log: (m, v) => v ? `println("${m}: $${v}")` : `println("${m}")`,
      info: (m, v) => v ? `println("${m}: $${v}")` : `println("${m}")`,
      debug: (m, v) => v ? `println("${m}: $${v}")` : `println("${m}")`,
      warn: (m, v) => v ? `println("${m}: $${v}")` : `println("${m}")`,
      error: (m, v) => v ? `System.err.println("${m}: $${v}")` : `System.err.println("${m}")`,
      table: (m, v) => v ? `println("${m}: $${v}")` : `println("${m}")`,
    },
    fn: [/^\s*(?:suspend\s+)?(?:override\s+)?fun\s+([A-Za-z_]\w*)\s*\(/],
    val: [/^\s*(?:val|var)\s+([A-Za-z_]\w*)\s*=/],
    comment: "//",
    logLine: /println\s*\(|System\.err\.println\s*\(/,
  },
  lua: {
    ident: /[A-Za-z_]\w*/,
    member: ".",
    default: "log",
    methods: {
      log: (m, v) => v ? `print("${m}: ", ${v})` : `print("${m}")`,
      info: (m, v) => v ? `print("${m}: ", ${v})` : `print("${m}")`,
      debug: (m, v) => v ? `print("${m}: ", ${v})` : `print("${m}")`,
      warn: (m, v) => v ? `print("${m}: ", ${v})` : `print("${m}")`,
      error: (m, v) => v ? `error("${m}: ", ${v})` : `error("${m}")`,
      table: (m, v) => v ? `print("${m}: ", ${v})` : `print("${m}")`,
    },
    fn: [/^\s*(?:local\s+)?function\s+(?:[\w.]+\s*[:.]\s*)?([A-Za-z_]\w*)\s*\(/],
    val: [/^\s*local\s+([A-Za-z_]\w*)\s*=/],
    comment: "--",
    logLine: /(?:print|error)\s*\(/,
  },
  sh: {
    ident: /[A-Za-z_]\w*/,
    member: ".",
    default: "log",
    methods: {
      log: (m, v) => v ? `echo "${m}: $${v}"` : `echo "${m}"`,
      info: (m, v) => v ? `echo "${m}: $${v}"` : `echo "${m}"`,
      debug: (m, v) => v ? `echo "${m}: $${v}"` : `echo "${m}"`,
      warn: (m, v) => v ? `echo "${m}: $${v}" >&2` : `echo "${m}" >&2`,
      error: (m, v) => v ? `echo "${m}: $${v}" >&2` : `echo "${m}" >&2`,
      table: (m, v) => v ? `echo "${m}: $${v}"` : `echo "${m}"`,
    },
    fn: [/^\s*([A-Za-z_]\w*)\s*\(\s*\)\s*\{/],
    val: [/^\s*([A-Za-z_]\w*)=/],
    comment: "#",
    logLine: /echo\s+"/,
  },
};

const EXT_ALIAS = {
  js: "js", jsx: "js", ts: "js", tsx: "js", mjs: "js", cjs: "js",
  py: "py", rs: "rs", go: "go", rb: "rb", php: "php", java: "java",
  zig: "zig", c: "c", h: "c", cpp: "cpp", cc: "cpp", cxx: "cpp", hpp: "cpp", hh: "cpp",
  cs: "csharp", swift: "swift", kt: "kotlin", kts: "kotlin",
  lua: "lua", sh: "sh", bash: "sh", zsh: "sh",
};

function langFor(file) {
  const ext = path.extname(file).slice(1).toLowerCase();
  return LANGS[EXT_ALIAS[ext] ?? "js"];
}

function indentOf(line) {
  return (line.match(/^[ \t]*/) || [""])[0];
}

function fail(msg) {
  console.error(`autolog: ${msg}`);
  process.exit(1);
}

// --- config ---------------------------------------------------------------
function configPath() {
  return path.join(os.homedir(), ".config", "zed", "autolog.json");
}

function loadConfig(file) {
  const p = file ?? configPath();
  const cfg = { ...DEFAULT_CONFIG };
  try {
    Object.assign(cfg, JSON.parse(fs.readFileSync(p, "utf8")));
  } catch (e) {
    if (e.code === "ENOENT") {
      try { fs.writeFileSync(p, JSON.stringify(DEFAULT_CONFIG, null, 2) + "\n"); } catch {}
    }
  }
  return cfg;
}

function buildMessage({ base, line, fn }, config) {
  const fl = [];
  if (config.includeFilename) fl.push(base);
  if (config.includeLineNum) fl.push(String(line));
  const parts = [fl.join(":")];
  if (config.includeFunction && fn) parts.push(fn);
  return (config.prefix || "") + parts.filter(Boolean).join(config.separator || " ") + (config.suffix || "");
}

function jsMethod(name, config) {
  const q = config.quote;
  const semi = config.semicolon ? ";" : "";
  if (name === "table") return (m, v) => v ? `console.table(${v})${semi}` : `console.log(${q}${m}${q})${semi}`;
  return (m, v) => v ? `console.${name}(${q}${m}${config.delimiter}${q}, ${v})${semi}` : `console.${name}(${q}${m}${q})${semi}`;
}

// --- heuristic helpers (non-JS languages, and JS fallback) ----------------
function findFn(lines, from, lang) {
  for (let i = from; i >= 0; i--) {
    const line = lines[i];
    for (const re of lang.fn) {
      const m = re.exec(line);
      if (m) return m[1];
    }
    if (lang.method) {
      const m = lang.method.exec(line);
      if (m && !JS_KEYWORDS.has(m[1])) {
        const ind = indentOf(line).length;
        let inClass = false;
        for (let j = i - 1; j >= 0; j--) {
          const ij = indentOf(lines[j]).length;
          if (ij >= ind) continue;
          if (lang.class.test(lines[j])) inClass = true;
          break;
        }
        if (inClass) return m[1];
      }
    }
  }
  return null;
}

function findValue(line, lang) {
  for (const re of lang.val) {
    const m = re.exec(line);
    if (m) return m[1];
  }
  return null;
}

function valueAtCursor(line, col, lang) {
  const pos = col - 1;
  if (pos < 0 || pos > line.length) return null;
  const re = new RegExp(lang.ident.source, "g");
  const toks = [];
  let m;
  while ((m = re.exec(line))) toks.push({ s: m.index, e: m.index + m[0].length, t: m[0] });
  if (!toks.length) return null;
  let idx = toks.findIndex((t) => pos >= t.s && pos < t.e);
  if (idx === -1) idx = toks.findIndex((t) => t.e === pos || t.s === pos);
  if (idx === -1) return null;
  if (SKIP.has(toks[idx].t)) return null;
  const ml = lang.member.length;
  let s = toks[idx].s;
  let e = toks[idx].e;
  while (s >= ml && line.slice(s - ml, s) === lang.member) {
    const prev = toks.find((t) => t.e === s - ml);
    if (!prev) break;
    s = prev.s;
  }
  while (e + ml <= line.length && line.slice(e, e + ml) === lang.member) {
    const next = toks.find((t) => t.s === e + ml);
    if (!next) break;
    e = next.e;
  }
  if (e < line.length && line[e] === "(") {
    let depth = 0;
    let j = e;
    for (; j < line.length; j++) {
      if (line[j] === "(") depth++;
      else if (line[j] === ")") {
        depth--;
        if (depth === 0) { j++; break; }
      }
    }
    e = j;
  }
  return line.slice(s, e);
}

function balance(line) {
  const s = line.replace(STRIP_RE, "");
  let d = 0;
  for (const ch of s) {
    if (ch === "(" || ch === "[") d++;
    else if (ch === ")" || ch === "]") d--;
  }
  return d;
}

function statementEnd(lines, start) {
  let depth = 0;
  let i = start;
  while (i < lines.length) {
    depth += balance(lines[i]);
    if (depth <= 0) break;
    i++;
  }
  return Math.min(i, lines.length - 1);
}


function endsWithContinuation(s) {
  const t = s.trimEnd();
  if (!t) return true; // blank line → statement continues
  return /[=+\-*/%&|^!<>?.,:(`~]$/.test(t) ||
    /(?:as|typeof|instanceof|in|of|return|await|yield|case|throw|else|new|do|extends|satisfies|implements)$/.test(t);
}

function jsStatementEndFrom(lines, startIdx, stripRe) {
  let d = 0; // (), [], {}, <>
  let t = 0; // ternary ? :
  for (let i = startIdx; i < lines.length; i++) {
    let s = stripRe ? lines[i].replace(stripRe, "$1") : lines[i];
    s = s.replace(STRIP_RE, "");
    for (let j = 0; j < s.length; j++) {
      const ch = s[j];
      const prev = s[j - 1];
      const next = s[j + 1];
      if (ch === "(" || ch === "[" || ch === "{") d++;
      else if (ch === ")" || ch === "]" || ch === "}") d--;
      else if (ch === "<" && next !== "=" && prev && /[\w$>\])]/.test(prev)) d++;
      else if (ch === ">" && d > 0 && prev !== "=" && prev !== "-") d--;
      else if (ch === "?" && next !== "." && next !== "?" && next !== "=" && next !== ":") t++;
      else if (ch === ":" && t > 0 && next !== ":") t--;
      else if (ch === ";" && d <= 0) return i + 1;
    }
    if (d <= 0 && t <= 0 && !endsWithContinuation(s)) return i + 1;
  }
  return lines.length;
}

function jsStatementEndLine(lines, startLine) {
  return jsStatementEndFrom(lines, startLine - 1, null);
}

// --- AST helpers (oxc, ESTree-compatible) ---------------------------------
function parseJS(file, content) {
  try {
    const res = parseSync(file, content, { sourceType: "unambiguous" });
    // A parse error makes oxc's recovered offsets unreliable → don't trust the AST.
    if (res.errors && res.errors.length > 0) return null;
    return res;
  } catch {
    return null;
  }
}

function childNodes(node) {
  const out = [];
  for (const k in node) {
    if (k === "start" || k === "end" || k === "type" || k === "loc" || k === "leadingComments" || k === "trailingComments" || k === "innerComments" || k === "extra" || k === "errors" || k === "tokens" || k === "comments" || k === "range") continue;
    const v = node[k];
    if (Array.isArray(v)) {
      for (const c of v) if (c && typeof c === "object" && c.type && typeof c.start === "number") out.push(c);
    } else if (v && typeof v === "object" && v.type && typeof v.start === "number") {
      out.push(v);
    }
  }
  return out;
}

// [root, ..., deepest-node-containing-offset]
function nodePath(node, offset) {
  if (typeof node.start !== "number" || node.start > offset || node.end < offset) return null;
  for (const child of childNodes(node)) {
    const sub = nodePath(child, offset);
    if (sub) return [node, ...sub];
  }
  return [node];
}

function lineColToOffset(lines, newline, row, col) {
  let off = 0;
  const lineIdx = Math.max(0, row - 1);
  for (let i = 0; i < lineIdx && i < lines.length; i++) off += lines[i].length + newline.length;
  return off + Math.max(0, col - 1);
}

function offsetToLine(lines, newline, offset) {
  let acc = 0;
  for (let i = 0; i < lines.length; i++) {
    const lineEnd = acc + lines[i].length;
    if (offset <= lineEnd) return i + 1;
    acc = lineEnd + newline.length;
  }
  return lines.length;
}

function isFunctionNode(n) {
  return FUNCTION_NODES.has(n.type);
}

function isMethodNode(n) {
  if (n.type === "MethodDefinition") return true;
  if (n.type === "Property" && isFunctionNode(n.value)) return true;
  return false;
}

function functionName(path, i) {
  const n = path[i];
  if (n.type === "FunctionDeclaration" || n.type === "FunctionExpression") return n.id?.name ?? null;
  if (n.type === "MethodDefinition" || n.type === "Property") {
    const k = n.key;
    if (k) return k.name ?? (k.value != null ? String(k.value) : null);
    return null;
  }
  for (let j = i - 1; j >= 0; j--) {
    const a = path[j];
    if (a.type === "VariableDeclarator" && a.init === n && a.id.type === "Identifier") return a.id.name;
    if (a.type === "Property" && a.value === n && a.key.type === "Identifier") return a.key.name;
  }
  return null;
}

function isInSignature(path, i) {
  const n = path[i];
  const deepest = path[path.length - 1];
  if (deepest === n) return true;
  const fnNode = isMethodNode(n) ? n.value : n;
  if (deepest === fnNode) return true;
  for (const idNode of [n.id, n.key]) {
    if (idNode && idNode.start <= deepest.start && deepest.end <= idNode.end) return true;
  }
  for (const p of fnNode.params ?? []) {
    if (p.start <= deepest.start && deepest.end <= p.end) return true;
  }
  return false;
}

function statementAncestor(path, idx) {
  for (let i = idx; i >= 0; i--) if (STATEMENT_TYPES.has(path[i].type)) return path[i];
  return null;
}

// Cursor is on a function (name/params/arrow) → log the function, place after it.
function functionTarget(path) {
  const deepest = path[path.length - 1];
  for (let i = path.length - 1; i >= 0; i--) {
    const n = path[i];
    if (n.type === "VariableDeclarator" && isFunctionNode(n.init) && n.id.start <= deepest.start && deepest.end <= n.id.end) {
      const stmt = statementAncestor(path, i);
      const name = n.id.type === "Identifier" ? n.id.name : null;
      return { name: name || "log", ref: name, stmt };
    }
    if (isMethodNode(n)) {
      if (!isInSignature(path, i)) return null;
      const stmt = statementAncestor(path, i);
      return { name: functionName(path, i) || "log", ref: null, stmt };
    }
    if (isFunctionNode(n)) {
      if (!isInSignature(path, i)) return null;
      const stmt = statementAncestor(path, i);
      if (!stmt) return null;
      const name = functionName(path, i);
      const ref = name; // named arrow/function-expression reference
      return { name, ref, stmt };
    }
  }
  return null;
}

function targetExpression(path) {
  const deepest = path[path.length - 1];
  let node = deepest;
  for (let i = path.length - 2; i >= 0; i--) if (CHAIN.has(path[i].type)) node = path[i]; else break;
  return node;
}

function pathFnName(path) {
  for (let i = path.length - 1; i >= 0; i--) {
    const n = path[i];
    if (isFunctionNode(n)) {
      const nm = functionName(path, i);
      if (nm) return nm;
    } else if (isMethodNode(n)) {
      const k = n.key;
      const nm = k ? (k.name ?? k.value) : null;
      if (nm != null) return String(nm);
    }
  }
  return null;
}

// --- cores -----------------------------------------------------------------
function manage({ base, newline, lines, lang, action }) {
  const re = lang.logLine;
  const esc = lang.comment.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const strip = new RegExp(`^(\\s*)${esc}\\s?`);
  // End line index (exclusive) of the log statement starting at line i.
  const stmtEnd = (i) => (lang.ast ? jsStatementEndFrom(lines, i, null) : i + 1);

  if (action === "comment") {
    for (let i = 0; i < lines.length; i++) {
      if (re.test(lines[i])) {
        const end = stmtEnd(i);
        for (let j = i; j < end; j++) lines[j] = lang.comment + " " + lines[j];
        i = end - 1;
      }
    }
  } else if (action === "uncomment") {
    for (let i = 0; i < lines.length; i++) {
      if (strip.test(lines[i]) && re.test(lines[i].replace(strip, "$1"))) {
        const end = lang.ast ? jsStatementEndFrom(lines, i, strip) : i + 1;
        for (let j = i; j < end; j++) {
          if (strip.test(lines[j])) lines[j] = lines[j].replace(strip, "$1");
        }
        i = end - 1;
      }
    }
  } else if (action === "delete") {
    const out = [];
    for (let i = 0; i < lines.length; i++) {
      if (re.test(lines[i])) i = stmtEnd(i) - 1; // skip the whole statement
      else out.push(lines[i]);
    }
    return { content: out.join(newline), lineNum: 0, stmt: "deleted all log lines" };
  } else if (action === "correct") {
    const fix = /(["'`])([^"'`]+?):(\d+)\s/;
    for (let i = 0; i < lines.length; i++) {
      if (re.test(lines[i])) lines[i] = lines[i].replace(fix, (_s, q) => `${q}${base}:${i + 1} `);
    }
  } else {
    fail(`unknown action: ${action}`);
  }
  return { content: lines.join(newline), lineNum: 0, stmt: `${action} done` };
}

function astCore({ file, content, row, col, selected, method, lang, config, newline, debug }) {
  const base = path.basename(file);
  const lines = content.split(newline);
  const rowN = Math.max(1, Math.min(row | 0, lines.length));
  const lineIdx = rowN - 1;
  const res = parseJS(file, content);
  const ast = res?.program;
  const impl = jsMethod(method || "log", config);

  if (selected && selected.trim() !== "") {
    if (selected.includes("\n") || selected.includes("\r")) fail("multi-line selections are not supported; select a single expression");
    const line = lines[lineIdx];
    let pos = line.indexOf(selected, Math.max(0, col - 1));
    if (pos === -1) pos = line.indexOf(selected);
    if (pos === -1) fail(`could not locate selection on line ${rowN}`);
    const offset = lineColToOffset(lines, newline, rowN, pos + 1);
    const fnName = (ast && pathFnName(nodePath(ast, offset) ?? [ast])) || "log";
    const msg = buildMessage({ base, line: rowN, fn: fnName }, config);
    const stmt = impl(msg, selected);
    lines[lineIdx] = line.slice(0, pos) + stmt + line.slice(pos + selected.length);
    return { content: lines.join(newline), lineNum: rowN, stmt };
  }

  if (!ast) return heuristicCore({ file, content, row, col, selected, method, lang, config, newline });

  const offset = lineColToOffset(lines, newline, rowN, col);
  const p = nodePath(ast, offset) ?? [ast];
  const ft = functionTarget(p);
  if (debug) {
    const deep = p[p.length - 1];
    console.error(`[debug] ext=${path.extname(file)} row=${rowN} col=${col} offset=${offset}`);
    console.error(`[debug] deepest=${deep?.type} [${deep?.start},${deep?.end}]`);
    console.error(`[debug] fnTarget=${ft ? JSON.stringify({ name: ft.name, ref: ft.ref, stmt: ft.stmt?.type }) : "none"}`);
  }

  if (ft && ft.stmt) {
    const stmt = ft.stmt;
    const startLine = offsetToLine(lines, newline, stmt.start);
    const insertLine = offsetToLine(lines, newline, stmt.end);
    const insertIdx = Math.min(insertLine, lines.length);
    const lineNum = insertIdx + 1;
    const msg = buildMessage({ base, line: lineNum, fn: ft.name }, config);
    const stmtStr = impl(msg, ft.ref);
    const indent = indentOf(lines[startLine - 1] ?? "");
    lines.splice(insertIdx, 0, indent + stmtStr);
    return { content: lines.join(newline), lineNum, stmt: stmtStr };
  }

  const tgt = targetExpression(p);
  let value;
  if (tgt.type === "VariableDeclarator" && tgt.id) value = content.slice(tgt.id.start, tgt.id.end);
  else if (STATEMENT_TYPES.has(tgt.type)) value = findValue(lines[lineIdx], lang);
  else value = content.slice(tgt.start, tgt.end);
  if (!value || !value.trim()) value = findValue(lines[lineIdx], lang);
  const fnName = pathFnName(p) || "log";
  const stmt = statementAncestor(p, p.length - 1);
  const startLine = offsetToLine(lines, newline, stmt ? stmt.start : offset);
  let insertLine = stmt ? offsetToLine(lines, newline, stmt.end) : rowN + 1;
  if (debug) console.error(`[debug] value=${JSON.stringify(value)} stmt=${stmt?.type} [${stmt?.start},${stmt?.end}] startLine=${startLine} insertLine=${insertLine}`);
  const insertIdx = Math.min(insertLine, lines.length);
  const lineNum = insertIdx + 1;
  const msg = buildMessage({ base, line: lineNum, fn: fnName }, config);
  const stmtStr = impl(msg, value);
  const indent = indentOf(lines[startLine - 1] ?? "");
  lines.splice(insertIdx, 0, indent + stmtStr);
  return { content: lines.join(newline), lineNum, stmt: stmtStr };
}

function heuristicCore({ file, content, row, col, selected, method, lang, config, newline }) {
  const base = path.basename(file);
  const lines = content.split(newline);
  const rowN = Math.max(1, Math.min(row | 0, lines.length));
  const lineIdx = rowN - 1;
  const impl = lang.ast
    ? jsMethod(method || "log", config)
    : (lang.methods[method] ?? lang.methods[lang.default]);
  const fn = findFn(lines, lineIdx, lang) || "log";

  if (selected && selected.trim() !== "") {
    if (selected.includes("\n") || selected.includes("\r")) fail("multi-line selections are not supported; select a single expression");
    const line = lines[lineIdx];
    let pos = line.indexOf(selected, Math.max(0, col - 1));
    if (pos === -1) pos = line.indexOf(selected);
    if (pos === -1) fail(`could not locate selection on line ${rowN}`);
    const msg = buildMessage({ base, line: rowN, fn }, config);
    const stmt = impl(msg, selected);
    lines[lineIdx] = line.slice(0, pos) + stmt + line.slice(pos + selected.length);
    return { content: lines.join(newline), lineNum: rowN, stmt };
  }

  // JS/TS: generic-aware statement end; others: paren/bracket scan.
  const insertIdx = lang.ast
    ? jsStatementEndLine(lines, rowN)
    : statementEnd(lines, lineIdx) + 1;
  const lineNum = insertIdx + 1;
  const value = valueAtCursor(lines[lineIdx], col, lang) ?? findValue(lines[lineIdx], lang);
  const msg = buildMessage({ base, line: lineNum, fn }, config);
  const stmt = impl(msg, value);
  lines.splice(insertIdx, 0, indentOf(lines[insertIdx - 1] ?? "") + stmt);
  return { content: lines.join(newline), lineNum, stmt };
}

function core({ file, content, row, col, selected, method, action = "insert", config = DEFAULT_CONFIG, debug = false }) {
  const lang = langFor(file);
  const base = path.basename(file);
  const newline = content.includes("\r\n") ? "\r\n" : "\n";
  const lines = content.split(newline);
  if (action !== "insert") return manage({ base, newline, lines, lang, action });
  if (lang.ast) return astCore({ file, content, row, col, selected, method, lang, config, newline, debug });
  return heuristicCore({ file, content, row, col, selected, method, lang, config, newline });
}

function parseArgv(argv) {
  const opts = { method: null, action: "insert", file: null, row: 0, col: 0, selected: "", config: null, debug: false };
  const pos = [];
  for (const a of argv) {
    if (a.startsWith("--method=")) opts.method = a.slice(9);
    else if (a.startsWith("--action=")) opts.action = a.slice(9);
    else if (a.startsWith("--config=")) opts.config = a.slice(9);
    else if (a === "--debug") opts.debug = true;
    else pos.push(a);
  }
  [opts.file, opts.row, opts.col] = [pos[0], parseInt(pos[1] ?? "1", 10), parseInt(pos[2] ?? "1", 10)];
  opts.selected = pos[3] ?? "";
  return opts;
}

function main(argv) {
  if (argv.includes("--selftest")) return selftest();
  const o = parseArgv(argv);
  if (!o.file) fail("usage: autolog.mjs [--method=M] [--action=A] [--config=P] <file> <row> <col> [selected_text]");
  if (!fs.existsSync(o.file)) fail(`file not found: ${o.file}`);
  const content = fs.readFileSync(o.file, "utf8");
  const config = loadConfig(o.config);
  const out = core({ ...o, content, config });
  fs.writeFileSync(o.file, out.content);
  console.log(`autolog: ${path.basename(o.file)}:${out.lineNum} — ${out.stmt.trim()}`);
}

// --- runnable self-check: node autolog.mjs --selftest ---------------------
function selftest() {
  let passed = 0;
  const colOf = (content, row, needle) => {
    const lines = content.split("\n");
    const idx = lines[row - 1].indexOf(needle);
    if (idx === -1) throw new Error(`needle "${needle}" not found on row ${row}`);
    return idx + 1;
  };
  const t = (name, file, content, row, col, selected, contains, opts = {}) => {
    const out = core({ file, content, row, col, selected, config: { ...DEFAULT_CONFIG, prefix: "", suffix: "", delimiter: ": ", separator: " " }, ...opts });
    for (const s of contains) {
      if (!out.content.includes(s)) {
        console.error(`FAIL ${name}: missing "${s}"\n--- result ---\n${out.content}`);
        process.exit(1);
      }
    }
    passed++;
  };

  // JS (AST path)
  t("js insert", "a.js", "function getUser() {\n    const user = await fetchUser();\n}\n", 2, 10, "", ['console.log("a.js:3 getUser: ", user);']);
  t("js arrow", "b.ts", "const load = async () => {\n  const data = 1;\n};\n", 2, 5, "", ['console.log("b.ts:3 load: ", data);']);
  t("js wrap", "c.js", "function f() {\n  const user = 1;\n}\n", 2, 8, "user", ['console.log("c.js:2 f: ", user);']);
  t("js continuation", "d.js", "function g() {\n  const x = foo(\n    1,\n    2\n  );\n}\n", 2, 5, "", ['console.log("d.js:6 g: ", x);']);
  t("js class method", "e.js", "class Service {\n  handle() {\n    if (ready) {\n      const ok = 1;\n    }\n  }\n}\n", 4, 7, "", ['console.log("e.js:5 handle: ", ok);']);
  t("js member", "k.js", "function f() {\n  const a = obj.user.name;\n}\n", 2, colOf("function f() {\n  const a = obj.user.name;\n}\n", 2, "name"), "", ['console.log("k.js:3 f: ", obj.user.name);']);
  t("js call", "l.js", "function f() {\n  const a = getX();\n}\n", 2, colOf("function f() {\n  const a = getX();\n}\n", 2, "getX"), "", ['console.log("l.js:3 f: ", getX());']);
  t("toplevel", "j.js", "const a = 1;\n", 1, 5, "", ['console.log("j.js:2 log: ", a);']);
  // the reported bug: cursor on a value inside a TS method must not log the signature
  t("ts value", "u.ts", "class Store {\n  isQuizFlowId(value: unknown): boolean {\n    const x = this.items.length;\n  }\n}\n", 3, colOf("class Store {\n  isQuizFlowId(value: unknown): boolean {\n    const x = this.items.length;\n  }\n}\n", 3, "x"), "", ['console.log("u.ts:4 isQuizFlowId: ", x);']);
  t("ts member", "u.ts", "class Store {\n  isQuizFlowId(value: unknown): boolean {\n    const x = this.items.length;\n  }\n}\n", 3, colOf("class Store {\n  isQuizFlowId(value: unknown): boolean {\n    const x = this.items.length;\n  }\n}\n", 3, "items"), "", ['console.log("u.ts:4 isQuizFlowId: ", this.items.length);']);
  // function-target: log the function itself, placed after it
  t("ts method name", "u.ts", "class Store {\n  isQuizFlowId(value: unknown): boolean {\n    const x = this.items.length;\n  }\n}\n", 2, colOf("class Store {\n  isQuizFlowId(value: unknown): boolean {\n    const x = this.items.length;\n  }\n}\n", 2, "isQuizFlowId"), "", ['console.log("u.ts:5 isQuizFlowId");', '  console.log']);
  t("arrow name", "v.ts", "const handler = (value: unknown) => {\n  const y = 1;\n};\n", 1, colOf("const handler = (value: unknown) => {\n  const y = 1;\n};\n", 1, "handler"), "", ['console.log("v.ts:4 handler: ", handler);']);
  t("iife", "w.js", "(() => {\n  const z = 1;\n})();\n", 1, colOf("(() => {\n  const z = 1;\n})();\n", 1, "=>"), "", ['})();\nconsole.log("w.js:4");']);
  t("fn decl name", "x.js", "function top() {\n  return 3;\n}\n", 1, colOf("function top() {\n  return 3;\n}\n", 1, "top"), "", ['console.log("x.js:4 top: ", top);']);
  // methods (config-driven JS templates)
  t("warn method", "m.js", "function f() {\n  const a = 1;\n}\n", 2, colOf("function f() {\n  const a = 1;\n}\n", 2, "a"), "", ['console.warn("m.js:3 f: ", a);'], { method: "warn" });
  t("table method", "n.js", "function f() {\n  const a = 1;\n}\n", 2, colOf("function f() {\n  const a = 1;\n}\n", 2, "a"), "", ['console.table(a);'], { method: "table" });
  t("custom method", "o.js", "function f() {\n  const a = 1;\n}\n", 2, colOf("function f() {\n  const a = 1;\n}\n", 2, "a"), "", ['console.trace("o.js:3 f: ", a);'], { method: "trace" });
  // config: single quote + prefix
  t("config quote prefix", "cfg.js", "function f() {\n  const a = 1;\n}\n", 2, colOf("function f() {\n  const a = 1;\n}\n", 2, "a"), "", ["console.log('🚀 cfg.js:3 f: ', a);"], { config: { ...DEFAULT_CONFIG, quote: "'", prefix: "🚀 ", delimiter: ": ", separator: " " } });

  // non-JS (heuristic path)
  t("py def", "f.py", "def main():\n    x = 1\n", 2, 5, "", ['print("f.py:3 main: ", x)']);
  t("rs fn", "g.rs", "fn main() {\n    let x = 1;\n}\n", 2, 5, "", ['eprintln!("g.rs:3 main: {:?}", x);']);
  t("go func", "h.go", "func run() {\n\tx := 1\n}\n", 2, 5, "", ['fmt.Println("h.go:3 run:", x)']);
  t("crlf", "i.js", "function f() {\r\n  const a = 1;\r\n}\r\n", 2, 5, "", ['\r\n  console.log("i.js:3 f: ", a);\r\n']);

  // log management
  t("comment", "p.js", "function f() {\n  console.log(\"p.js:2 f: \", 1);\n}\n", 1, 1, "", ['//   console.log("p.js:2 f: ", 1);'], { action: "comment" });
  t("uncomment", "q.js", "function f() {\n  // console.log(\"q.js:2 f: \", 1);\n}\n", 1, 1, "", ['console.log("q.js:2 f: ", 1);'], { action: "uncomment" });
  t("delete", "r.js", "function f() {\n  console.log(\"r.js:2 f: \", 1);\n  const a = 2;\n}\n", 1, 1, "", ["const a = 2;"], { action: "delete" });
  t("correct", "s.js", "function f() {\n  console.log(\"s.js:9 f: \", 1);\n}\n", 1, 1, "", ['console.log("s.js:2 f: ", 1);'], { action: "correct" });

  console.log(`selftest: ${passed} cases passed`);
}

main(process.argv.slice(2));
