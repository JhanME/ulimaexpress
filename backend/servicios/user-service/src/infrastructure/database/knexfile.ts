import { loadUserEnv } from '../../config/env';
import { createUserKnexConfig } from './knex';

export default createUserKnexConfig(loadUserEnv());
