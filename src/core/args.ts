/**
 * Fail closed on mistyped options. A silently ignored typo such as
 * `--profle work` or `--no-agnets` could widen what gets collected or uploaded.
 */
export function unknownOption(
  args: readonly string[],
  valueFlags: readonly string[],
  booleanFlags: readonly string[],
  positionals = 0,
): string | undefined {
  let seen = 0;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    const name = arg.split('=')[0]!;
    if (valueFlags.includes(name)) {
      if (!arg.includes('=')) i++;
      continue;
    }
    if (booleanFlags.includes(arg)) continue;
    if (!arg.startsWith('-') && seen < positionals) {
      seen++;
      continue;
    }
    return arg.startsWith('-') ? `Unknown option "${arg}".` : `Unexpected argument "${arg}".`;
  }
  return undefined;
}

export const SCAN_VALUE_FLAGS = ['--root', '--profile', '--policy'];
export const SCAN_FLAGS = ['--gh-pr', '--no-agents', '--fast', '--force-policy', '--json'];
export const CAPTURE_VALUE_FLAGS = [...SCAN_VALUE_FLAGS, '--related-root'];
export const CAPTURE_FLAGS = [...SCAN_FLAGS, '--maintenance', '--scheduled', '--hook'];
export const CONFIG_VALUE_FLAGS = ['--store', '--store-account', '--root', '--profile', '--policy', '--ai-provider'];
