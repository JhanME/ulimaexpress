import { loadOrderEnv } from '../../config/env';
import { createOrderKnexConfig } from './knex';

export default createOrderKnexConfig(loadOrderEnv());
