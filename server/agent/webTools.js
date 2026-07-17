import { promises as fs } from "node:fs";
import path from "node:path";
import { spawn } from "node:child_process";
import vm from "node:vm";
import { resolveWorkspacePath, WORKSPACE_ROOT } from "./workspace.js";

export function getWebToolInfos() {
  return [
    {
      name: "check_web_app",
      description:
        "Check a static HTML web app: referenced CSS/JS files, JavaScript syntax, simple CSS selector matches, onclick handlers, and calculator smoke behavior when detected.",
      inputSchema: {
        type: "object",
        properties: {
          entry: {
            type: "string"
          }
        },
        required: ["entry"]
      },
      handler: checkWebApp
    }
  ];
}

async function checkWebApp(input = {}) {
  const target = resolveWorkspacePath(input.entry);

  if (!target.ok) {
    return {
      ok: false,
      blocked: true,
      tool: "check_web_app",
      path: input.entry || "",
      cwd: WORKSPACE_ROOT,
      output: target.reason
    };
  }

  const issues = [];
  const notes = [];

  try {
    const html = await fs.readFile(target.path, "utf8");
    const baseDir = path.dirname(target.path);
    const refs = extractReferences(html);
    const domTokens = extractHtmlTokens(html);

    notes.push(`entry: ${target.relativePath}`);
    notes.push(`stylesheets: ${refs.stylesheets.length}`);
    notes.push(`scripts: ${refs.scripts.length}`);

    for (const stylesheet of refs.stylesheets) {
      const cssPath = path.resolve(baseDir, stylesheet);
      const cssCheck = await checkCssFile(cssPath, stylesheet, domTokens);
      notes.push(...cssCheck.notes);
      issues.push(...cssCheck.issues);
    }

    const jsSources = [];

    for (const script of refs.scripts) {
      const jsPath = path.resolve(baseDir, script);
      const jsCheck = await checkJsFile(jsPath, script);
      notes.push(...jsCheck.notes);
      issues.push(...jsCheck.issues);

      if (jsCheck.content) {
        jsSources.push({
          label: script,
          content: jsCheck.content
        });
      }
    }

    const handlerCheck = checkOnclickHandlers(html, jsSources);
    notes.push(...handlerCheck.notes);
    issues.push(...handlerCheck.issues);

    const calculatorCheck = runCalculatorSmoke(html, jsSources);

    if (calculatorCheck) {
      notes.push(...calculatorCheck.notes);
      issues.push(...calculatorCheck.issues);
    }

    return {
      ok: issues.length === 0,
      blocked: false,
      tool: "check_web_app",
      path: target.relativePath,
      cwd: WORKSPACE_ROOT,
      output: [
        issues.length ? "issues:" : "issues: none",
        ...issues.map((issue) => `- ${issue}`),
        "notes:",
        ...notes.map((note) => `- ${note}`)
      ].join("\n")
    };
  } catch (error) {
    return {
      ok: false,
      blocked: false,
      tool: "check_web_app",
      path: target.relativePath,
      cwd: WORKSPACE_ROOT,
      output: error.message
    };
  }
}

function extractReferences(html) {
  return {
    stylesheets: Array.from(
      html.matchAll(/<link\b[^>]*href=["']([^"']+)["'][^>]*>/gi)
    )
      .map((match) => match[1])
      .filter((href) => !/^(?:https?:)?\/\//i.test(href)),
    scripts: Array.from(
      html.matchAll(/<script\b[^>]*src=["']([^"']+)["'][^>]*>/gi)
    )
      .map((match) => match[1])
      .filter((src) => !/^(?:https?:)?\/\//i.test(src))
  };
}

function extractHtmlTokens(html) {
  const ids = new Set(
    Array.from(html.matchAll(/\bid=["']([^"']+)["']/gi)).map((match) => match[1])
  );
  const classes = new Set();

  for (const match of html.matchAll(/\bclass=["']([^"']+)["']/gi)) {
    for (const className of match[1].split(/\s+/)) {
      if (className) {
        classes.add(className);
      }
    }
  }

  return {
    ids,
    classes
  };
}

async function checkCssFile(cssPath, label, domTokens) {
  try {
    const css = await fs.readFile(cssPath, "utf8");
    const selectors = extractSimpleSelectors(css);
    const issues = [];

    for (const className of selectors.classes) {
      if (!domTokens.classes.has(className)) {
        issues.push(`CSS selector .${className} has no matching class in HTML`);
      }
    }

    for (const id of selectors.ids) {
      if (!domTokens.ids.has(id)) {
        issues.push(`CSS selector #${id} has no matching id in HTML`);
      }
    }

    return {
      issues,
      notes: [`css ok: ${label}`]
    };
  } catch (error) {
    return {
      issues: [`missing or unreadable CSS ${label}: ${error.message}`],
      notes: []
    };
  }
}

function extractSimpleSelectors(css) {
  const classes = new Set();
  const ids = new Set();

  for (const block of css.matchAll(/([^{}]+)\{/g)) {
    const selectorText = block[1];

    for (const match of selectorText.matchAll(/([.#])([a-zA-Z_-][\w-]*)/g)) {
      if (match[1] === ".") {
        classes.add(match[2]);
      } else {
        ids.add(match[2]);
      }
    }
  }

  return {
    classes,
    ids
  };
}

async function checkJsFile(jsPath, label) {
  try {
    const content = await fs.readFile(jsPath, "utf8");
    const syntax = await runNodeCheck(jsPath);

    return {
      content,
      issues: syntax.ok ? [] : [`JavaScript syntax failed for ${label}: ${syntax.output}`],
      notes: [`js syntax ${syntax.ok ? "ok" : "failed"}: ${label}`]
    };
  } catch (error) {
    return {
      content: "",
      issues: [`missing or unreadable JS ${label}: ${error.message}`],
      notes: []
    };
  }
}

function runNodeCheck(jsPath) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, ["--check", jsPath], {
      stdio: ["ignore", "pipe", "pipe"]
    });
    let output = "";

    child.stdout.on("data", (chunk) => {
      output += chunk.toString();
    });
    child.stderr.on("data", (chunk) => {
      output += chunk.toString();
    });
    child.on("close", (exitCode) => {
      resolve({
        ok: exitCode === 0,
        output: output.trim()
      });
    });
    child.on("error", (error) => {
      resolve({
        ok: false,
        output: error.message
      });
    });
  });
}

function checkOnclickHandlers(html, jsSources) {
  const calls = Array.from(html.matchAll(/\bonclick=["']([^"']+)["']/gi))
    .flatMap((match) => Array.from(match[1].matchAll(/\b([a-zA-Z_$][\w$]*)\s*\(/g)))
    .map((match) => match[1]);
  const definedFunctions = new Set();

  for (const source of jsSources) {
    for (const match of source.content.matchAll(/\bfunction\s+([a-zA-Z_$][\w$]*)\s*\(/g)) {
      definedFunctions.add(match[1]);
    }

    for (const match of source.content.matchAll(/\b(?:const|let|var)\s+([a-zA-Z_$][\w$]*)\s*=\s*(?:\([^)]*\)|[a-zA-Z_$][\w$]*)\s*=>/g)) {
      definedFunctions.add(match[1]);
    }
  }

  const issues = [];

  for (const call of new Set(calls)) {
    if (!definedFunctions.has(call)) {
      issues.push(`onclick handler ${call}() is not defined in referenced JS`);
    }
  }

  return {
    issues,
    notes: calls.length ? [`onclick handlers checked: ${Array.from(new Set(calls)).join(", ")}`] : []
  };
}

function runCalculatorSmoke(html, jsSources) {
  if (
    !/\bappend\s*\(/.test(html) ||
    !/\bcompute\s*\(/.test(html) ||
    !jsSources.length
  ) {
    return null;
  }

  const sandbox = {
    displayValue: "",
    document: {
      getElementById(id) {
        if (id !== "display") {
          return null;
        }

        return {
          get value() {
            return sandbox.displayValue;
          },
          set value(nextValue) {
            sandbox.displayValue = String(nextValue);
          }
        };
      }
    }
  };
  const context = vm.createContext(sandbox);

  try {
    for (const source of jsSources) {
      new vm.Script(source.content, {
        filename: source.label
      }).runInContext(context, {
        timeout: 1000
      });
    }

    vm.runInContext(
      "clearDisplay(); append('1'); append('+'); append('2');",
      context,
      {
        timeout: 1000
      }
    );

    const expression = sandbox.displayValue;

    if (expression !== "1+2") {
      return {
        issues: [
          `calculator input smoke expected display to build 1+2 before compute, got ${expression}`,
          "append(v) should append to the current display value, usually display.value += v, instead of replacing it"
        ],
        notes: ["calculator smoke failed while building expression"]
      };
    }

    vm.runInContext("compute();", context, {
      timeout: 1000
    });

    if (sandbox.displayValue !== "3") {
      return {
        issues: [
          `calculator smoke expected 1 + 2 = 3, got ${sandbox.displayValue}`,
          "compute() should evaluate the full display expression after append(v) has built it",
          "suggested calculator JS: function append(v){const d=document.getElementById('display');d.value+=v;} function clearDisplay(){document.getElementById('display').value='';} function compute(){const d=document.getElementById('display');const expr=d.value;if(!/^[0-9+\\-*/().\\s]+$/.test(expr)){d.value='Error';return;}try{d.value=String(Function('return ('+expr+')')());}catch(e){d.value='Error';}}"
        ],
        notes: ["calculator smoke failed"]
      };
    }

    return {
      issues: [],
      notes: ["calculator smoke ok: 1 + 2 = 3"]
    };
  } catch (error) {
    return {
      issues: [`calculator smoke failed: ${error.message}`],
      notes: []
    };
  }
}
