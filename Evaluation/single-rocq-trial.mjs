/** Expose only the single-candidate trial modes in the evaluation control arm. */
export const inject = ['tools']

export function apply(ctx) {
  ctx.on('agent/created', ({ agent }) => {
    const trial = ctx.tools.get('rocq_try')
    const batch = trial?.description.indexOf('Supply file, line, column and either code or ordered alternatives. ')
    const revision = trial?.description.indexOf('To revise a retained candidate')
    if (!trial || batch === undefined || batch < 0 || revision === undefined || revision <= batch
      || !trial.parameters.properties?.alternatives) {
      throw new Error('The evaluation control requires the current rocq_try definition.')
    }
    const properties = { ...trial.parameters.properties }
    delete properties.alternatives
    delete properties.stop
    agent.ctx.tools.register({
      ...trial,
      description: trial.description.slice(0, batch) + 'Supply file, line, column and code for a fresh trial. '
        + trial.description.slice(revision),
      parameters: { ...trial.parameters, properties },
      async execute(args, exec) {
        if (typeof args === 'object' && args !== null && ('alternatives' in args || 'stop' in args)) {
          throw new Error('Supply one candidate with code.')
        }
        return trial.execute(args, exec)
      },
    })
  })
}
