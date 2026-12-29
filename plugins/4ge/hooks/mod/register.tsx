import type { Register } from 'claude-code'
import { createShadowKernel } from './kernel'
import { registerShadow } from './shadow'
import { createOperatorView, registerOperator } from './operator'

export const register: Register = on => {
  const kernel = createShadowKernel()
  const view = createOperatorView()
  registerShadow(on, kernel, view)
  registerOperator(on, kernel, view)
}
