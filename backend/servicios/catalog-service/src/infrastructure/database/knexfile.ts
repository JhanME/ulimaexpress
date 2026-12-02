import { loadCatalogEnv } from '../../config/env';
import { createCatalogKnexConfig } from './knex';

export default createCatalogKnexConfig(loadCatalogEnv());
