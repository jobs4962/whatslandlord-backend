import { Router } from 'express';
import { deviceEndpoint } from '../services/messagePush';

const router = Router();
router.post('/devices', deviceEndpoint);
router.delete('/devices', deviceEndpoint);
export default router;
