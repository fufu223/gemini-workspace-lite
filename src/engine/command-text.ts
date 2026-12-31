export function singleLine(text: string, maxLen = 140): string {
  const compact = text.replace(/\s+/g, " ").trim();
  return compact.length > maxLen ? `${compact.slice(0, maxLen - 1)}…` : compact;
}

const SHELL_WRAPPER_RE =
  /^(?:(?:powershell|pwsh)(?:\.exe)?\s+(?:(?:-NoProfile|-NonInteractive|-NoLogo|-NoExit|-STA|-MTA|-ExecutionPolicy\s+\S+)\s+)*(?:-Command|-c)\s+|cmd(?:\.exe)?\s+\/c\s+)/i;

const COMMAND_PREAMBLE_RES = [
  /^\[Console\]::(?:OutputEncoding|InputEncoding)\s*=\s*[^;]*(?:;\s*|$)/i,
  /^\$OutputEncoding\s*=\s*[^;]*(?:;\s*|$)/i,
  /^\$ErrorActionPreference\s*=\s*[^;]*(?:;\s*|$)/i,
  /^chcp\s+65001(?:\.com)?\s*(?:;\s*|&&\s*|\s+)/i,
  /^(?:set|export)\s+PYTHONIOENCODING\s*=\s*[^;&\s]+\s*(?:;\s*|&&\s*)/i,
];

/**
 * Strip common shell wrappers (`powershell -NoProfile -Command "..."`, `cmd /c ...`)
 * and encoding/locale preambles so the activity summary shows the actual command.
 */
export function stripCommandBoilerplate(raw: string): string {
  let s = singleLine(raw, 4000);
  const wrapper = s.match(SHELL_WRAPPER_RE);
  if (wrapper) {
    s = s.slice(wrapper[0].length).trim();
    if (
      s.length >= 2
      && ((s.startsWith('"') && s.endsWith('"')) || (s.startsWith("'") && s.endsWith("'")))
    ) {
      s = s.slice(1, -1);
    }
    s = s.replace(/\\"/g, '"').trim();
  }
  for (let i = 0; i < 12 && s; i += 1) {
    let changed = false;
    for (const re of COMMAND_PREAMBLE_RES) {
      const next = s.replace(re, "").trim();
      if (next !== s) {
        s = next;
        changed = true;
      }
    }
    if (!changed) break;
  }
  return s;
}

const ANALYSIS_PREAMBLE_RES = [
  /^\s*\[Console\]::(?:OutputEncoding|InputEncoding)\s*=\s*[^;\n]*(?:;|\n|$)/i,
  /^\s*\$OutputEncoding\s*=\s*[^;\n]*(?:;|\n|$)/i,
  /^\s*\$ErrorActionPreference\s*=\s*[^;\n]*(?:;|\n|$)/i,
  /^\s*chcp\s+65001(?:\.com)?\s*(?:;|\n|\s+)/i,
  /^\s*(?:set|export)\s+PYTHONIOENCODING\s*=\s*[^;&\n\s]+\s*(?:;|&&|\n|\s+)/i,
];

/**
 * Strip shell wrappers/preambles for security classification WITHOUT flattening newlines
 * or truncating long commands (both would let a trailing dangerous statement slip through).
 */
export function stripCommandBoilerplateForAnalysis(raw: string): string {
  let s = String(raw ?? "").replace(/\r\n?/g, "\n");
  const wrapper = s.match(SHELL_WRAPPER_RE);
  if (wrapper) {
    s = s.slice(wrapper[0].length).trim();
    if (
      s.length >= 2
      && ((s.startsWith('"') && s.endsWith('"')) || (s.startsWith("'") && s.endsWith("'")))
    ) {
      s = s.slice(1, -1);
    }
    s = s.replace(/\\"/g, '"').trim();
  }
  for (let i = 0; i < 12 && s; i += 1) {
    let changed = false;
    for (const re of ANALYSIS_PREAMBLE_RES) {
      const next = s.replace(re, "").trimStart();
      if (next !== s) {
        s = next;
        changed = true;
      }
    }
    if (!changed) break;
  }
  return s;
}
