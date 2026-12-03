/**
 * Plantillas de correo (HTML + texto). Solo llevan el código de un solo uso: nunca el JWT ni
 * enlaces con datos sensibles. El código son 6 dígitos, así que no requiere escape HTML.
 */
export interface MailContent {
  subject: string;
  text: string;
  html: string;
}

function layout(title: string, intro: string, code: string, ttlMinutes: number): string {
  return `<!DOCTYPE html>
<html lang="es">
<body style="margin:0;padding:24px;background:#f5f5f2;font-family:Arial,Helvetica,sans-serif;color:#1d1d1b">
  <table role="presentation" width="100%" style="max-width:480px;margin:0 auto;background:#ffffff;border-radius:12px;padding:28px">
    <tr><td>
      <p style="margin:0 0 16px;font-size:18px;font-weight:bold;color:#c2410c">UL Express</p>
      <h1 style="margin:0 0 12px;font-size:20px">${title}</h1>
      <p style="margin:0 0 20px;font-size:15px;line-height:1.5">${intro}</p>
      <p style="margin:0 0 20px;font-size:32px;font-weight:bold;letter-spacing:8px;text-align:center">${code}</p>
      <p style="margin:0 0 12px;font-size:14px;color:#6b6b66">El código vence en ${ttlMinutes} minutos y solo puede usarse una vez.</p>
      <p style="margin:0;font-size:14px;color:#6b6b66">Si no solicitaste este correo, ignóralo: tu cuenta sigue segura.</p>
    </td></tr>
  </table>
</body>
</html>`;
}

export function verificationEmail(code: string, ttlMinutes: number): MailContent {
  const intro = 'Usa este código para verificar tu correo institucional y activar tu cuenta.';
  return {
    subject: 'UL Express: tu código de verificación',
    text: [
      'UL Express',
      '',
      intro,
      '',
      `Código: ${code}`,
      '',
      `El código vence en ${ttlMinutes} minutos y solo puede usarse una vez.`,
      'Si no solicitaste este correo, ignóralo: tu cuenta sigue segura.',
    ].join('\n'),
    html: layout('Verifica tu cuenta', intro, code, ttlMinutes),
  };
}

export function passwordResetEmail(code: string, ttlMinutes: number): MailContent {
  const intro = 'Usa este código para restablecer tu contraseña de UL Express.';
  return {
    subject: 'UL Express: código para restablecer tu contraseña',
    text: [
      'UL Express',
      '',
      intro,
      '',
      `Código: ${code}`,
      '',
      `El código vence en ${ttlMinutes} minutos y solo puede usarse una vez.`,
      'Si no solicitaste este correo, ignóralo: tu contraseña no cambiará.',
    ].join('\n'),
    html: layout('Restablece tu contraseña', intro, code, ttlMinutes),
  };
}
