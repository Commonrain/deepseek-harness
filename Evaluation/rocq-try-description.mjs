/** Override the model-facing Rocq trial wording for one evaluation arm. */
export const inject = ['tools']

export function apply(ctx, config) {
  if (typeof config?.description !== 'string' || !['file', 'line', 'column'].every(
    field => typeof config.parameters?.[field] === 'string',
  )) throw new Error('The Rocq description arm requires tool, file, line and column descriptions.')

  ctx.on('agent/created', ({ agent }) => {
    const trial = ctx.tools.get('rocq_try')
    if (!trial?.parameters.properties) throw new Error('The evaluation arm requires rocq_try.')
    const properties = { ...trial.parameters.properties }
    for (const field of ['file', 'line', 'column']) {
      if (!properties[field]) throw new Error(`rocq_try is missing the ${field} parameter.`)
      properties[field] = { ...properties[field], description: config.parameters[field] }
    }
    agent.ctx.tools.register({ ...trial, description: config.description, parameters: { ...trial.parameters, properties } })
  })
}
