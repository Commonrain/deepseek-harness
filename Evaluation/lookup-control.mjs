/** Apply the lookup treatment to each evaluation agent's visible tools. */
export const inject = ['tools']

export function apply(ctx, config) {
  if (typeof config.enabled !== 'boolean') throw new Error('Lookup evaluation requires a boolean enabled setting.')
  if (!config.enabled) {
    ctx.on('agent/created', ({ agent }) => {
      agent.ctx.tools.restrict({ deny: ['rocq_lookup'] })
    })
  }
}
