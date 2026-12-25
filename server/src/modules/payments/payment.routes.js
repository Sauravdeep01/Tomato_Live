import { env } from '../../config/env.js';
import { AppError } from '../../utils/AppError.js';
import { baseWebhookEnvelopeSchema, paymentSucceededWebhookSchema } from './payment.schema.js';
import { verifyWebhookSignature } from './payment.signature.js';
import { processPaymentSucceededEvent } from './payment.service.js';

function formatZodIssues(issues) {
  return issues.map((issue) => ({
    field: issue.path.join('.') || 'root',
    message: issue.message,
  }));
}

export async function paymentWebhookHandler(req, res, next) {
  try {
    const rawBody = Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0);
    if (rawBody.length === 0) {
      throw new AppError('Empty webhook request body', 400, 'INVALID_PAYLOAD');
    }

    const { timestamp } = verifyWebhookSignature({
      headerValue: req.get('X-Signature'),
      rawBody,
      secret: env.paymentWebhookSecret,
      toleranceSeconds: env.paymentWebhookToleranceSeconds,
    });

    let parsedJson;
    try {
      parsedJson = JSON.parse(rawBody.toString('utf8'));
    } catch {
      throw new AppError('Malformed JSON webhook body', 400, 'INVALID_JSON');
    }

    const envelope = baseWebhookEnvelopeSchema.safeParse(parsedJson);
    if (!envelope.success) {
      throw new AppError(
        'Validation failed',
        400,
        'VALIDATION_ERROR',
        formatZodIssues(envelope.error.issues),
      );
    }

    if (envelope.data.type !== 'payment.succeeded') {
      return res.status(200).json({
        received: true,
        ignored: true,
        eventId: envelope.data.id,
        type: envelope.data.type,
      });
    }

    const succeeded = paymentSucceededWebhookSchema.safeParse(parsedJson);
    if (!succeeded.success) {
      throw new AppError(
        'Validation failed',
        400,
        'VALIDATION_ERROR',
        formatZodIssues(succeeded.error.issues),
      );
    }

    const result = await processPaymentSucceededEvent({
      event: succeeded.data,
      signatureTimestamp: timestamp,
    });

    return res.status(200).json(result);
  } catch (error) {
    return next(error);
  }
}
