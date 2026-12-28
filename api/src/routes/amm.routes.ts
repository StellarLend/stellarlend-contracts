import { Router } from 'express';
import { z } from 'zod';
import * as ammController from '../controllers/amm.controller';
import { validateQuery } from '../middleware/validation';
import { PositiveI128String } from '../utils/validators';

const router = Router();
const quoteQuerySchema = z.object({
  amountIn: PositiveI128String,
  direction: z.enum(['a_for_b', 'b_for_a']),
});

router.get('/quote', validateQuery(quoteQuerySchema), ammController.getQuote);
router.get('/pool', ammController.getPool);

export default router;
