import { Request, Response } from 'express';
import { config } from '../config';
import { StellarService } from '../services/stellar.service';

const stellarService = new StellarService();

const unavailable = (res: Response) =>
  res.status(503).json({
    success: false,
    error: 'AMM service unavailable',
    code: 'AMM_UNAVAILABLE',
  });

export const getQuote = async (req: Request, res: Response) => {
  if (!config.stellar.ammContractId) return unavailable(res);
  try {
    const { amountIn, direction } = req.query as {
      amountIn: string;
      direction: 'a_for_b' | 'b_for_a';
    };
    return res.json(await stellarService.getAmmQuote(amountIn, direction));
  } catch {
    return unavailable(res);
  }
};

export const getPool = async (_req: Request, res: Response) => {
  if (!config.stellar.ammContractId) return unavailable(res);
  try {
    return res.json(await stellarService.getAmmPool());
  } catch {
    return unavailable(res);
  }
};
