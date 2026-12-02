import { loadDeliveryEnv } from '../../config/env';
import { createDeliveryKnexConfig } from './knex';

export default createDeliveryKnexConfig(loadDeliveryEnv());
