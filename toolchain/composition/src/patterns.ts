// Package-name patterns used in workspace-layout.json: "stripe" matches stripe and stripe/sub,
// "@aws-sdk/*" matches every package in the scope, "ultravox*" matches any name starting so.

export function packageOf(specifier: string): string {
  if (specifier.startsWith('@')) {
    const [scope, name] = specifier.split('/');
    return name === undefined ? specifier : `${scope}/${name}`;
  }
  return specifier.split('/')[0] ?? specifier;
}

export function matches(pattern: string, specifier: string): boolean {
  const name = packageOf(specifier);
  if (pattern.endsWith('/*')) return name.startsWith(pattern.slice(0, -1));
  if (pattern.endsWith('*')) return name.startsWith(pattern.slice(0, -1));
  return name === pattern;
}

export function matchesAny(patterns: Iterable<string>, specifier: string): boolean {
  for (const pattern of patterns) if (matches(pattern, specifier)) return true;
  return false;
}
