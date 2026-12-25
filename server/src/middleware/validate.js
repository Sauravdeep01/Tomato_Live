import { AppError } from '../utils/AppError.js';

function formatZodIssues(issues) {
  return issues.map((issue) => ({
    field: issue.path.join('.') || 'root',
    message: issue.message,
  }));
}

export function validate(schemas) {
  return (req, _res, next) => {
    const validated = {};

    for (const part of ['body', 'params', 'query']) {
      if (!schemas[part]) continue;

      const result = schemas[part].safeParse(req[part]);
      if (!result.success) {
        return next(
          new AppError(
            'Validation failed',
            400,
            'VALIDATION_ERROR',
            formatZodIssues(result.error.issues),
          ),
        );
      }

      validated[part] = result.data;
      if (part === 'body') {
        req.body = result.data;
      }
    }

    req.validated = validated;
    return next();
  };
}
