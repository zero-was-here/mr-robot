import dns from "node:dns/promises";
import { runShellCommand } from "./shellTool.js";
import { WORKSPACE_ROOT } from "./workspace.js";

const DEFAULT_TIMEOUT_MS = 15000;
const MAX_BODY_CHARS = 12000;
const TOOL_INVENTORY_COMMANDS = [
  "curl",
  "python3",
  "node",
  "npm",
  "npx",
  "git",
  "brew",
  "openssl",
  "dig",
  "host",
  "nslookup",
  "nmap",
  "nikto",
  "whatweb",
  "nuclei",
  "ffuf",
  "gobuster",
  "jq",
  "whois"
];

export function getWebAssessmentToolInfos() {
  return [
    {
      name: "tool_inventory",
      description:
        "List useful local command-line tools available for coding and authorized web assessment.",
      inputSchema: {
        type: "object",
        properties: {
          commands: {
            type: "array",
            items: {
              type: "string"
            }
          }
        }
      },
      handler: toolInventory
    },
    {
      name: "dns_lookup",
      description:
        "Resolve DNS records for a hostname using this Mac's network resolver.",
      inputSchema: {
        type: "object",
        properties: {
          hostname: {
            type: "string"
          }
        },
        required: ["hostname"]
      },
      handler: dnsLookup
    },
    {
      name: "http_request",
      description:
        "Make a bounded outbound HTTP request for authorized website testing. Returns status, headers, final URL, and a truncated body.",
      inputSchema: {
        type: "object",
        properties: {
          url: {
            type: "string"
          },
          method: {
            type: "string"
          }
        },
        required: ["url"]
      },
      handler: httpRequest
    },
    {
      name: "web_probe",
      description:
        "Run a safe first-pass web probe for an authorized target: DNS, HTTP/HTTPS reachability, headers, robots.txt, sitemap.xml, and common status evidence.",
      inputSchema: {
        type: "object",
        properties: {
          target: {
            type: "string"
          }
        },
        required: ["target"]
      },
      handler: webProbe
    }
  ];
}

async function toolInventory(input = {}) {
  const commands = Array.isArray(input.commands) && input.commands.length
    ? input.commands.filter((command) => typeof command === "string")
    : TOOL_INVENTORY_COMMANDS;
  const quoted = commands.map(shellQuote).join(" ");
  const script = [
    "for cmd in",
    quoted,
    "; do",
    "found_path=$(command -v \"$cmd\" 2>/dev/null || true);",
    "if [ -n \"$found_path\" ]; then printf '%s=%s\\n' \"$cmd\" \"$found_path\"; else printf '%s=missing\\n' \"$cmd\"; fi;",
    "done"
  ].join(" ");
  const result = await runShellCommand(script);

  return {
    ok: result.ok,
    blocked: result.blocked,
    tool: "tool_inventory",
    command: script,
    cwd: WORKSPACE_ROOT,
    exitCode: result.exitCode,
    output: result.output
  };
}

async function dnsLookup(input = {}) {
  const hostname = normalizeHostname(input.hostname);

  if (!hostname) {
    return failed("dns_lookup", "invalid hostname");
  }

  const lines = [`hostname: ${hostname}`];

  for (const recordType of ["A", "AAAA", "CNAME", "MX", "TXT"]) {
    try {
      const records = await dns.resolve(hostname, recordType);
      lines.push(`${recordType}: ${JSON.stringify(records)}`);
    } catch (error) {
      lines.push(`${recordType}: ${error.code || error.message}`);
    }
  }

  return {
    ok: true,
    blocked: false,
    tool: "dns_lookup",
    path: hostname,
    cwd: WORKSPACE_ROOT,
    output: lines.join("\n")
  };
}

async function httpRequest(input = {}) {
  const target = normalizeUrl(input.url);

  if (!target.ok) {
    return failed("http_request", target.reason, {
      path: input.url || ""
    });
  }

  const method = normalizeMethod(input.method || "GET");
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), DEFAULT_TIMEOUT_MS);

  try {
    const response = await fetch(target.url, {
      method,
      redirect: "follow",
      signal: controller.signal,
      headers: {
        "User-Agent": "MrRobotLocalAgent/0.1"
      }
    });
    const body = method === "HEAD" ? "" : await response.text();
    const headers = Array.from(response.headers.entries())
      .map(([key, value]) => `${key}: ${value}`)
      .join("\n");

    return {
      ok: true,
      blocked: false,
      tool: "http_request",
      path: target.url,
      cwd: WORKSPACE_ROOT,
      output: [
        `url: ${target.url}`,
        `finalUrl: ${response.url}`,
        `status: ${response.status} ${response.statusText}`,
        "headers:",
        headers || "[none]",
        "body:",
        truncate(body || "[empty]", MAX_BODY_CHARS)
      ].join("\n")
    };
  } catch (error) {
    return failed("http_request", error.message, {
      path: target.url
    });
  } finally {
    clearTimeout(timer);
  }
}

async function webProbe(input = {}) {
  const target = normalizeUrl(input.target);

  if (!target.ok) {
    return failed("web_probe", target.reason, {
      path: input.target || ""
    });
  }

  const url = new URL(target.url);
  const lines = [
    `target: ${target.url}`,
    `host: ${url.hostname}`,
    "note: outbound probing does not require a local listening service"
  ];
  const dnsResult = await dnsLookup({
    hostname: url.hostname
  });
  lines.push("", "dns:", dnsResult.output);

  for (const probeUrl of buildProbeUrls(url)) {
    const result = await httpRequest({
      url: probeUrl,
      method: probeUrl.endsWith("/robots.txt") || probeUrl.endsWith("/sitemap.xml")
        ? "GET"
        : "HEAD"
    });
    lines.push("", `probe: ${probeUrl}`, result.output);
  }

  return {
    ok: true,
    blocked: false,
    tool: "web_probe",
    path: target.url,
    cwd: WORKSPACE_ROOT,
    output: truncate(lines.join("\n"), 24000)
  };
}

function buildProbeUrls(url) {
  const origins = [];

  if (url.protocol === "http:" || url.protocol === "https:") {
    origins.push(url.origin);
  }

  const alternateProtocol = url.protocol === "https:" ? "http:" : "https:";
  origins.push(`${alternateProtocol}//${url.host}`);

  return Array.from(new Set(origins)).flatMap((origin) => [
    `${origin}/`,
    `${origin}/robots.txt`,
    `${origin}/sitemap.xml`
  ]);
}

function normalizeHostname(value) {
  const hostname = String(value || "")
    .trim()
    .replace(/^https?:\/\//i, "")
    .split("/")[0]
    .replace(/:\d+$/, "");

  if (
    hostname === "localhost" ||
    /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)*$/i.test(
      hostname
    )
  ) {
    return hostname;
  }

  return "";
}

function normalizeUrl(value) {
  const raw = String(value || "").trim();

  if (!raw) {
    return {
      ok: false,
      reason: "empty url"
    };
  }

  const candidate = /^https?:\/\//i.test(raw) ? raw : `https://${raw}`;

  try {
    const url = new URL(candidate);

    if (!["http:", "https:"].includes(url.protocol)) {
      return {
        ok: false,
        reason: "only http and https URLs are supported"
      };
    }

    return {
      ok: true,
      url: url.href
    };
  } catch {
    return {
      ok: false,
      reason: `invalid url: ${raw}`
    };
  }
}

function normalizeMethod(value) {
  const method = String(value || "GET").trim().toUpperCase();
  return ["GET", "HEAD", "OPTIONS"].includes(method) ? method : "GET";
}

function failed(tool, output, extra = {}) {
  return {
    ok: false,
    blocked: false,
    tool,
    cwd: WORKSPACE_ROOT,
    output,
    ...extra
  };
}

function truncate(value, limit) {
  const text = String(value || "");
  return text.length <= limit ? text : `${text.slice(0, limit)}\n[truncated]`;
}

function shellQuote(value) {
  return `'${String(value).replace(/'/g, "'\\''")}'`;
}
