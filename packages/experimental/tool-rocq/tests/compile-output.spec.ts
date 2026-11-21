/** Real-world compiler output forms without project-specific commands or layouts. */
import { describe, expect, it } from 'vitest'
import { summarizeCompile } from '../src/compile-output.ts'

const warning = 'File "./Subject.v", line 1, characters 0-23:\nWarning: An old notation is deprecated.\n[deprecated,default]'
const error = 'File "./Subject.v", line 4, characters 6-7:\nError:\nIn environment\nn : nat\nThe term "I" has type "True" '
  + 'while it is expected to have type "n = n".'

describe('Coq/Rocq build summaries', () => {
  it.each(['coqc Subject.v', 'rocq compile Subject.v', './coqc -R . Test Subject.v', 'opam exec --switch=test -- coqc Subject.v',
    'coqc -vos Subject.v'])(
    'returns OK for a silent compiler success (%s)', (command) => {
      expect(summarizeCompile(command, 0, '', '')).toMatchObject({ text: 'OK', omitted: false })
    })

  it.each(['Checked interfaces only.', 'PASS'])('preserves project status while omitting compiler traces (%s)', (status) => {
    const output = '+ coqc --version\nThe Coq Proof Assistant, version 8.20.1\ncompiled with OCaml 4.14.2\n'
      + `+ coqc -where\n/opt/coq/lib\n+ coqdep -sort Base.v Subject.v\nBase.v Subject.v + coqc Subject.v\n${status}\n`
    expect(summarizeCompile('bash project-check.sh', 0, output, warning)).toMatchObject({
      text: `OK\n${status}`, omitted: true,
    })
  })

  it('keeps full multi-line errors after a script merges stdout and stderr', () => {
    expect(summarizeCompile('./project-check', 1, `${warning}\n${error}\n`, '')).toMatchObject({
      text: error, omitted: true,
      error: { file: './Subject.v', line: 4, byteColumn: 6, text: error },
    })
  })

  it('preserves an error printed by a script that exits successfully', () => {
    expect(summarizeCompile('make keep-going', 0, '', error)?.text).toContain('Compiler error reported despite shell exit code 0.')
  })

  it('preserves project output after a recognized warning', () => {
    expect(summarizeCompile('./build.sh', 0, `${warning}\nProject certificate saved.`, '')?.text).toContain('Project certificate saved.')
  })

  it('omits a tagged warning without a file location in direct compiler output', () => {
    expect(summarizeCompile('coqc Subject.v', 0, '', 'Warning: Duplicate load path. [overriding-logical-loadpath]')).toMatchObject({
      text: 'OK', omitted: true,
    })
  })

  it.each([
    ['coqc --version', 0, 'The Coq Proof Assistant, version 8.20.1', ''],
    ['cat log.txt', 0, warning, ''],
    ['bash build.sh', 1, '', 'A dependency is unavailable.'],
    ['bash build.sh', 0, 'Project report saved.', ''],
  ] as const)('keeps unrelated or unknown output verbatim (%s)', (command, exitCode, stdout, stderr) => {
    expect(summarizeCompile(command, exitCode, stdout, stderr)).toBeUndefined()
  })
})
