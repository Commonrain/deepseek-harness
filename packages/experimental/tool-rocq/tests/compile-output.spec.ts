/** Real-world compiler output forms without project-specific commands or layouts. */
import { describe, expect, it } from 'vitest'
import { summarizeCompile } from '../src/compile-output.ts'

const warning = 'File "./Subject.v", line 1, characters 0-23:\nWarning: An old notation is deprecated.\n[deprecated,default]'
const error = 'File "./Subject.v", line 4, characters 6-7:\nError:\nIn environment\nn : nat\nThe term "I" has type "True" '
  + 'while it is expected to have type "n = n".'

describe('Coq/Rocq build summaries', () => {
  it.each(['Checked interfaces only.', 'PASS'])('preserves project status while omitting compiler traces (%s)', (status) => {
    const output = '+ coqc --version\nThe Coq Proof Assistant, version 8.20.1\ncompiled with OCaml 4.14.2\n'
      + `+ coqc -where\n/opt/coq/lib\n+ coqdep -sort Base.v Subject.v\nBase.v Subject.v + coqc Subject.v\n${status}\n`
    expect(summarizeCompile(0, output, warning)).toMatchObject({
      text: `OK\n${status}`, omitted: true,
    })
  })

  it('keeps full multi-line errors after a script merges stdout and stderr', () => {
    expect(summarizeCompile(1, `${warning}\n${error}\n`, '')).toMatchObject({
      text: error, omitted: true,
      error: { file: './Subject.v', line: 4, byteColumn: 6, text: error },
    })
  })

  it.each([[error, ''], ['', error]])('recognizes a located compiler error even when the shell exits successfully', (stdout, stderr) => {
    const summary = summarizeCompile(0, stdout, stderr)
    expect(summary?.text).toContain('Compiler error reported despite shell exit code 0.')
    expect(summary?.error).toEqual({ file: './Subject.v', line: 4, byteColumn: 6, text: error })
  })

  it('preserves project output after a recognized warning', () => {
    expect(summarizeCompile(0, `${warning}\nProject certificate saved.`, '')?.text).toContain('Project certificate saved.')
  })

  it('omits a tagged warning without a file location when output identifies a Coq build', () => {
    const unlocatedWarning = 'Warning: Duplicate load path. [overriding-logical-loadpath]'
    expect(summarizeCompile(0, '+ coqc Subject.v', unlocatedWarning)).toMatchObject({
      text: 'OK', omitted: true,
    })
    expect(summarizeCompile(1, `${error}\n${unlocatedWarning}`, '')).toMatchObject({ text: error, omitted: true })
  })

  it.each([
    [0, '', ''],
    [0, 'The Coq Proof Assistant, version 8.20.1', ''],
    [0, '', 'Warning: A dependency is unavailable. [missing-dependency]'],
    [1, '', 'A dependency is unavailable.'],
    [0, 'Project report saved.', ''],
  ] as const)('keeps unrelated or unknown output verbatim (%s, %s, %s)', (exitCode, stdout, stderr) => {
    expect(summarizeCompile(exitCode, stdout, stderr)).toBeUndefined()
  })
})
