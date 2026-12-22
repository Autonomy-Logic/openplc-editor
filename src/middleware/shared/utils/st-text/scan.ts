/** Structured Text and Instruction List source read as code, skipping string literals and comments. */

/** Ranges `[start, end)` of `source` that are code: outside `'…'`/`"…"` strings, `(* … *)` and `// …` comments. */
export function stCodeRanges(source: string): Array<[number, number]> {
  const ranges: Array<[number, number]> = []
  let from = 0
  let index = 0
  const skipTo = (end: number) => {
    if (index > from) ranges.push([from, index])
    index = end
    from = end
  }
  while (index < source.length) {
    const char = source[index]
    if (char === "'" || char === '"') {
      let end = index + 1
      while (end < source.length && source[end] !== char) end += source[end] === '$' ? 2 : 1
      skipTo(Math.min(end + 1, source.length))
    } else if (char === '(' && source[index + 1] === '*') {
      const close = source.indexOf('*)', index + 2)
      skipTo(close === -1 ? source.length : close + 2)
    } else if (char === '/' && source[index + 1] === '/') {
      const close = source.indexOf('\n', index)
      skipTo(close === -1 ? source.length : close)
    } else {
      index++
    }
  }
  if (from < source.length) ranges.push([from, source.length])
  return ranges
}

const inRanges = (ranges: ReadonlyArray<[number, number]>, start: number, end: number): boolean =>
  ranges.some(([from, to]) => start >= from && end <= to)

/** Matches of the global regular expression `pattern` that lie wholly in code. */
export function stCodeMatches(source: string, pattern: RegExp): RegExpExecArray[] {
  const ranges = stCodeRanges(source)
  const matches: RegExpExecArray[] = []
  const scan = new RegExp(pattern.source, pattern.flags.includes('g') ? pattern.flags : `${pattern.flags}g`)
  for (let match = scan.exec(source); match !== null; match = scan.exec(source)) {
    if (match[0] === '') scan.lastIndex++
    else if (inRanges(ranges, match.index, match.index + match[0].length)) matches.push(match)
  }
  return matches
}

/** Index of the first whole-word, case-insensitive `keyword` in code at or after `from`, or -1. */
export function findStKeyword(source: string, keyword: string, from = 0): number {
  const match = stCodeMatches(source, new RegExp(`\\b${keyword}\\b`, 'gi')).find((candidate) => candidate.index >= from)
  return match ? match.index : -1
}

/** `source` with every match of `pattern` in code replaced by `replacement`; strings and comments are kept. */
export function replaceInStCode(source: string, pattern: RegExp, replacement: string): string {
  let result = ''
  let last = 0
  for (const match of stCodeMatches(source, pattern)) {
    result += source.slice(last, match.index) + replacement
    last = match.index + match[0].length
  }
  return result + source.slice(last)
}
