import type { Register } from 'claude-code'

import { hooks } from './engine'
import { shape } from './shape'

export const register: Register = on => hooks(on, shape)
