import path from "node:path";

export const WORKSPACE_ROOT = path.resolve(
  process.env.AGENT_CWD || process.cwd()
);

export function resolveWorkspacePath(inputPath = ".") {
  const rawPath = typeof inputPath === "string" && inputPath.trim()
    ? inputPath.trim()
    : ".";
  const resolvedPath = path.resolve(WORKSPACE_ROOT, rawPath);

  if (
    process.env.AGENT_ALLOW_OUTSIDE_WORKSPACE !== "1" &&
    !isInsidePath(resolvedPath, WORKSPACE_ROOT)
  ) {
    return {
      ok: false,
      path: resolvedPath,
      reason: `path is outside workspace: ${rawPath}`
    };
  }

  return {
    ok: true,
    path: resolvedPath,
    relativePath: path.relative(WORKSPACE_ROOT, resolvedPath) || "."
  };
}

function isInsidePath(candidatePath, parentPath) {
  const relativePath = path.relative(parentPath, candidatePath);
  return (
    relativePath === "" ||
    (!relativePath.startsWith("..") && !path.isAbsolute(relativePath))
  );
}
