import { Router } from 'express';
import { directSmsController } from '../controllers/directSms.controller';

const router = Router();

router.get('/:tenantId', (req, res, next) => directSmsController.getThread(req, res, next));
router.post('/:tenantId/send', (req, res, next) => directSmsController.send(req, res, next));

export default router;

