import { renderEmail, renderText, type EmailDocument } from '../layout/base';
import { paragraph, referenceBlock, signOff } from '../layout/components';

/**
 * The email carrying a forgotten-password code.
 *
 * One email for every JMK app, because the password is the person's account's: the
 * website, the telecaller app and the HR app all use it. The code is the first thing in
 * the message and the only thing in the preheader, for reading from a notification. It
 * is not in the subject, which shows on lock screens.
 *
 * No link, for the reason given in employeeVerification: a link carries its secret in a
 * URL. The code is typed into the screen the person already has open.
 */
export type PasswordResetEmailData = {
  name: string;
  code: string;
  expiresInMinutes: number;
};

export function passwordResetEmail(data: PasswordResetEmailData): EmailDocument {
  const expiry = `This code expires in ${data.expiresInMinutes} minutes.`;

  return {
    subject: 'Your JMK password reset code',
    html: renderEmail({
      title: 'Reset your password',
      preheader: expiry,
      content: [
        paragraph(`Hello ${data.name},`),
        paragraph(
          'Enter this code to choose a new password for your JMK account. The new password ' +
            'works everywhere you sign in to JMK.',
        ),
        referenceBlock('Your code:', data.code),
        paragraph(expiry, { muted: true }),
        paragraph(
          'If you did not ask to reset your password, you can ignore this email. Your ' +
            'password stays as it is, and nobody can use this code without it.',
          { muted: true, size: 13 },
        ),
        signOff(),
      ].join('\n'),
    }),
    text: renderText([
      `Hello ${data.name},`,
      '',
      'Enter this code to choose a new password for your JMK account.',
      'The new password works everywhere you sign in to JMK.',
      '',
      `Code: ${data.code}`,
      '',
      expiry,
      '',
      'If you did not ask to reset your password, you can ignore this email.',
      '',
      'Warm regards,',
      'JMK Global Holdings',
    ]),
  };
}
