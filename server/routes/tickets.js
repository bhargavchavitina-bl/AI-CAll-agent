import express from 'express';
import { z } from 'zod';

const uuidSchema = z.string().uuid();

export function createTicketsRouter({ supabaseClient } = {}) {
  const router = express.Router();

  router.get('/:id', async (req, res, next) => {
    try {
      const parsedId = uuidSchema.safeParse(req.params.id);
      if (!parsedId.success) {
        const err = new Error('Ticket id must be a valid UUID');
        err.statusCode = 400;
        err.code = 'INVALID_TICKET_ID';
        return next(err);
      }

      const { data, error } = await supabaseClient
        .from('tickets')
        .select(
          'id, city, locality, operator, symptom, time_observed, indoor_outdoor, device_model, tests_performed, customer_impact, status, created_at'
        )
        .eq('id', parsedId.data)
        .maybeSingle();

      if (error) {
        return next(new Error(`Failed to fetch ticket: ${error.message}`));
      }

      if (!data) {
        return res.status(404).json({
          error: 'Ticket not found',
          code: 'TICKET_NOT_FOUND',
        });
      }

      return res.status(200).json({ ticket: data });
    } catch (err) {
      return next(err);
    }
  });

  return router;
}
