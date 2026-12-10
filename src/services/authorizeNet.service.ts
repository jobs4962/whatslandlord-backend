import https from 'https';
import { AppError } from '../utils/appError';

export interface AuthorizeNetChargeRequest {
  amount: number;
  cardNumber?: string;
  expirationDate?: string;
  cvv?: string;
  routingNumber?: string;
  accountNumber?: string;
  accountType?: 'checking' | 'savings';
  bankName?: string;
  nameOnAccount?: string;
  paymentMethod?: string;
  description?: string;
}

export interface AuthorizeNetResponse {
  success: boolean;
  transactionId?: string;
  responseCode?: string;
  authorizationCode?: string;
  message: string;
  rawResponse?: any;
}

export interface AuthorizeNetVerificationResult {
  success: boolean;
  amount?: number;
  status?: string;
  authCode?: string;
  message: string;
}

export class AuthorizeNetService {
  /**
   * Reads Authorize.Net credentials strictly from process.env without hardcoded defaults.
   */
  public getConfig() {
    const apiLoginId = (process.env.AUTHORIZE_NET_API_LOGIN_ID || '').trim();
    const transactionKey = (process.env.AUTHORIZE_NET_TRANSACTION_KEY || '').trim();
    const envName = (process.env.AUTHORIZE_NET_ENV || 'sandbox').trim().toLowerCase();
    const isSandbox = envName !== 'production' && envName !== 'live';

    if (!apiLoginId || !transactionKey || apiLoginId.includes('your_api')) {
      throw new AppError(
        'Authorize.Net credentials (AUTHORIZE_NET_API_LOGIN_ID / AUTHORIZE_NET_TRANSACTION_KEY) are missing or not configured.',
        500,
        'PAYMENT_GATEWAY_NOT_CONFIGURED'
      );
    }

    return {
      apiLoginId,
      transactionKey,
      environment: isSandbox ? 'sandbox' : 'production',
      isSandbox,
      apiHostname: isSandbox ? 'apitest.authorize.net' : 'api.authorize.net',
      hostedUrl: isSandbox ? 'https://test.authorize.net/payment/payment' : 'https://accept.authorize.net/payment/payment',
    };
  }

  private resolveReturnBaseUrl(returnBaseUrl?: string): string {
    const candidates = [
      returnBaseUrl,
      process.env.FRONTEND_URL,
      process.env.CORS_ORIGIN?.split(',')[0],
      'http://localhost:5173',
    ];

    for (const candidate of candidates) {
      const cleaned = (candidate || '').trim().replace(/\/+$/, '');
      if (cleaned && /^https?:\/\/.+/i.test(cleaned)) {
        return cleaned;
      }
    }
    return 'http://localhost:5173';
  }

  private postGatewayRequest(hostname: string, payload: unknown): Promise<any> {
    return new Promise((resolve, reject) => {
      const postData = JSON.stringify(payload);
      const req = https.request(
        {
          hostname,
          port: 443,
          path: '/xml/v1/request.api',
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'Content-Length': Buffer.byteLength(postData),
          },
        },
        (res) => {
          let body = '';
          res.on('data', (chunk) => {
            body += chunk;
          });
          res.on('end', () => {
            try {
              const cleanBody = body.replace(/^\uFEFF/, '');
              const parsed = JSON.parse(cleanBody);
              resolve(parsed);
            } catch (err: any) {
              reject(new AppError(`Invalid JSON response from Authorize.Net gateway: ${err.message}`, 502, 'GATEWAY_BAD_RESPONSE'));
            }
          });
        }
      );

      req.on('error', (err) => {
        reject(new AppError(`Unable to reach Authorize.Net gateway: ${err.message}`, 502, 'GATEWAY_CONNECTION_ERROR'));
      });

      req.write(postData);
      req.end();
    });
  }

  /**
   * Generates a real Authorize.Net Accept Hosted Payment Form Token.
   */
  async getHostedPaymentToken(data: {
    amount: number;
    planName: string;
    description?: string;
    returnBaseUrl?: string;
    communicatorUrl?: string;
    returnUrl?: string;
    cancelUrl?: string;
  }): Promise<{ token: string; hostedUrl: string; environment: string }> {
    const config = this.getConfig();
    const baseUrl = this.resolveReturnBaseUrl(data.returnBaseUrl);
    const resolvedReturnUrl = data.returnUrl || `${baseUrl}/landing`;
    const resolvedCancelUrl = data.cancelUrl || `${baseUrl}/landing`;
    const resolvedCommunicatorUrl = data.communicatorUrl || `${baseUrl}/iframeCommunicator.html`;

    const payload = {
      getHostedPaymentPageRequest: {
        merchantAuthentication: {
          name: config.apiLoginId,
          transactionKey: config.transactionKey,
        },
        transactionRequest: {
          transactionType: 'authCaptureTransaction',
          amount: Number(data.amount).toFixed(2),
          order: {
            description: (data.description || `SaaS Subscription Plan: ${data.planName}`).slice(0, 255),
          },
        },
        hostedPaymentSettings: {
          setting: [
            {
              settingName: 'hostedPaymentReturnOptions',
              settingValue: JSON.stringify({
                showReceipt: true,
                url: resolvedReturnUrl,
                urlText: 'Return to Workspace',
                cancelUrl: resolvedCancelUrl,
                cancelUrlText: 'Cancel Checkout',
              }),
            },
            {
              settingName: 'hostedPaymentButtonOptions',
              settingValue: JSON.stringify({ text: 'Pay & Subscribe' }),
            },
            {
              settingName: 'hostedPaymentPaymentOptions',
              settingValue: JSON.stringify({ cardCodeRequired: true, showCreditCard: true, showBankAccount: true }),
            },
            {
              settingName: 'hostedPaymentIFrameCommunicatorUrl',
              settingValue: JSON.stringify({ url: resolvedCommunicatorUrl }),
            },
          ],
        },
      },
    };

    const parsed = await this.postGatewayRequest(config.apiHostname, payload);
    const resultCode = parsed?.messages?.resultCode;
    const gatewayMsg = parsed?.messages?.message?.[0]?.text;

    if (resultCode !== 'Ok' || !parsed?.token) {
      throw new AppError(
        gatewayMsg || 'Authorize.Net failed to issue a hosted payment session token.',
        502,
        'HOSTED_TOKEN_ERROR'
      );
    }

    return {
      token: parsed.token,
      hostedUrl: config.hostedUrl,
      environment: config.environment,
    };
  }

  /**
   * Executes a live Authorize.Net authCaptureTransaction request.
   */
  async chargePayment(data: AuthorizeNetChargeRequest): Promise<AuthorizeNetResponse> {
    const config = this.getConfig();

    const payload: any = {
      createTransactionRequest: {
        merchantAuthentication: {
          name: config.apiLoginId,
          transactionKey: config.transactionKey,
        },
        refId: `REF-${Date.now()}`,
        transactionRequest: {
          transactionType: 'authCaptureTransaction',
          amount: Number(data.amount).toFixed(2),
          order: {
            description: (data.description || 'SaaS Subscription Payment via Authorize.Net').slice(0, 255),
          },
        },
      },
    };

    if (data.cardNumber) {
      payload.createTransactionRequest.transactionRequest.payment = {
        creditCard: {
          cardNumber: data.cardNumber.replace(/\s+/g, ''),
          expirationDate: data.expirationDate ? data.expirationDate.replace('/', '') : '',
          cardCode: data.cvv || '',
        },
      };
    } else if (data.routingNumber && data.accountNumber) {
      payload.createTransactionRequest.transactionRequest.payment = {
        bankAccount: {
          accountType: data.accountType || 'checking',
          routingNumber: data.routingNumber,
          accountNumber: data.accountNumber,
          nameOnAccount: data.nameOnAccount || 'Account Holder',
          bankName: data.bankName || 'Partner Bank',
        },
      };
    } else {
      throw new AppError('Payment method details are required.', 400, 'VALIDATION_ERROR');
    }

    const parsed = await this.postGatewayRequest(config.apiHostname, payload);
    const txResponse = parsed?.transactionResponse || {};
    const messages = parsed?.messages || {};

    const isApproved =
      messages.resultCode === 'Ok' &&
      (txResponse.responseCode === '1' || txResponse.responseCode === 1) &&
      Boolean(txResponse.transId) &&
      String(txResponse.transId) !== '0';

    if (isApproved) {
      return {
        success: true,
        transactionId: String(txResponse.transId),
        responseCode: String(txResponse.responseCode),
        authorizationCode: txResponse.authCode || undefined,
        message: txResponse.messages?.[0]?.description || 'Transaction approved via Authorize.Net.',
        rawResponse: parsed,
      };
    }

    const errText =
      txResponse.errors?.[0]?.errorText ||
      messages.message?.[0]?.text ||
      'Payment declined by Authorize.Net gateway.';

    return {
      success: false,
      transactionId: txResponse.transId && String(txResponse.transId) !== '0' ? String(txResponse.transId) : undefined,
      responseCode: txResponse.responseCode ? String(txResponse.responseCode) : undefined,
      message: errText,
      rawResponse: parsed,
    };
  }

  /**
   * Verifies transaction approval status and amount directly with Authorize.Net.
   */
  async verifyTransaction(transactionId: string, expectedMinAmount?: number): Promise<AuthorizeNetVerificationResult> {
    const cleanTxId = (transactionId || '').trim();
    if (
      !cleanTxId ||
      cleanTxId === '0' ||
      cleanTxId.startsWith('AUTHNET-SIM') ||
      cleanTxId.startsWith('AUTHNET-SANDBOX') ||
      cleanTxId.startsWith('AUTHNET-HOSTED') ||
      cleanTxId.startsWith('FAILED-')
    ) {
      return {
        success: false,
        message: 'Invalid or unverified Authorize.Net transaction ID.',
      };
    }

    const config = this.getConfig();
    const payload = {
      getTransactionDetailsRequest: {
        merchantAuthentication: {
          name: config.apiLoginId,
          transactionKey: config.transactionKey,
        },
        transId: cleanTxId,
      },
    };

    try {
      const parsed = await this.postGatewayRequest(config.apiHostname, payload);
      const messages = parsed?.messages || {};

      if (messages.resultCode !== 'Ok' || !parsed?.transaction) {
        const errText = messages.message?.[0]?.text || 'Failed to verify transaction details with Authorize.Net.';
        return {
          success: false,
          message: errText,
        };
      }

      const tx = parsed.transaction;
      const allowedStatuses = [
        'authorizedPendingCapture',
        'capturedPendingSettlement',
        'settledSuccessfully',
        'underReview',
      ];
      const isApproved = allowedStatuses.includes(tx.transactionStatus);
      const verifiedAmount = Number(tx.authAmount ?? tx.settleAmount ?? 0);

      if (!isApproved) {
        return {
          success: false,
          amount: verifiedAmount,
          status: tx.transactionStatus,
          message: `Transaction status is ${tx.transactionStatus || 'not approved'}.`,
        };
      }

      if (expectedMinAmount !== undefined && verifiedAmount < expectedMinAmount - 0.01) {
        return {
          success: false,
          amount: verifiedAmount,
          status: tx.transactionStatus,
          message: `Verified amount ($${verifiedAmount}) is less than required plan price ($${expectedMinAmount}).`,
        };
      }

      return {
        success: true,
        amount: verifiedAmount,
        status: tx.transactionStatus,
        authCode: tx.authCode || undefined,
        message: 'Transaction verified and approved.',
      };
    } catch (err: any) {
      return {
        success: false,
        message: err?.message || 'Authorize.Net transaction verification failed.',
      };
    }
  }
}

export const authorizeNetService = new AuthorizeNetService();
