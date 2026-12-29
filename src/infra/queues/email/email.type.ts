export interface Email {
  to: string;
  subject: string;
  templateName: 'verify-email' | 'forgot-password' | 'new-session';
  context: Record<string, unknown>;
  metadata: Record<string, unknown>;
}
