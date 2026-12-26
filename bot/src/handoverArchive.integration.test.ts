import { describe } from 'vitest';
import { handovers } from './test/bots.js';

describe('a shard that changes hands in the middle of', () => handovers('archive'));
