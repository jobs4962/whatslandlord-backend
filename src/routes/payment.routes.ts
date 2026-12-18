import { Router } from 'express';
import { paymentController } from '../controllers/payment.controller';
import { validateRequest } from '../middlewares/validate.middleware';
import { createPaymentSchema } from '../validations/payment.validation';

const router = Router();

router.get('/active-gateway', (req, res, next) => paymentController.getActiveGateway(req, res, next));
router.post('/razorpay-order', (req, res, next) => paymentController.createRazorpayOrder(req, res, next));
router.post('/verify-razorpay', (req, res, next) => paymentController.verifyRazorpayPayment(req, res, next));
router.post('/stripe-session', (req, res, next) => paymentController.createStripeSession(req, res, next));
router.post('/verify-stripe', (req, res, next) => paymentController.verifyStripePayment(req, res, next));
router.post('/authorizenet-token', (req, res, next) => paymentController.createAuthorizeNetToken(req, res, next));
router.post('/verify-authorizenet', (req, res, next) => paymentController.verifyAuthorizeNetPayment(req, res, next));
router.get('/', (req, res, next) => paymentController.getAll(req, res, next));
router.get('/:id', (req, res, next) => paymentController.getById(req, res, next));
router.post('/', validateRequest(createPaymentSchema), (req, res, next) => paymentController.processPayment(req, res, next));
router.put('/:id', (req, res, next) => paymentController.updatePayment(req, res, next));
router.delete('/:id', (req, res, next) => paymentController.deletePayment(req, res, next));

export default router;
