import {
  Body,
  Button,
  Column,
  Container,
  Head,
  Heading,
  Hr,
  Html,
  Link,
  Preview,
  Row,
  Section,
  Text,
} from '@react-email/components';
import type { ReactNode } from 'react';

export const palette = {
  accent: '#4d57bd',
  success: '#12724c',
  warning: '#96570c',
  danger: '#ba3237',
  panel: '#f5f6f8',
  accentSoft: '#e6e8fa',
  text: '#1c1f27',
  muted: '#4b5060',
  border: '#d8dbe1',
  surface: '#ffffff',
  canvas: '#f4f5f7',
  contrast: '#ffffff',
} as const;

const dark = {
  accent: '#7b83eb',
  success: '#4cb782',
  warning: '#f2c94c',
  danger: '#ea5a5f',
  panel: '#18191d',
  accentSoft: '#1e2140',
  text: '#e4e4e6',
  muted: '#8a8f98',
  border: '#26262a',
  surface: '#0f1011',
  canvas: '#060607',
  contrast: '#08080a',
} as const;

const theme = `
@media (prefers-color-scheme: dark) {
  .canvas, .canvas > table > tbody > tr > td { background-color: ${dark.canvas} !important; }
  .panel { background-color: ${dark.panel} !important; }
  .sheet { background-color: ${dark.surface} !important; }
  .ink { color: ${dark.text} !important; }
  .muted { color: ${dark.muted} !important; }
  .rule { border-color: ${dark.border} !important; }
  .tint { background-color: ${dark.accentSoft} !important; }
  .success {color:${dark.success} !important;}
  .warning {color:${dark.warning} !important;}
  .danger {color:${dark.danger} !important;}
  .link { color: ${dark.accent} !important; }
  .fill { background-color: ${dark.accent} !important; color: ${dark.contrast} !important; }
}
@media (max-width: 480px) { .pad { padding: 22px 18px !important; } .field-label { min-height: 33px !important; } .canvas > table > tbody > tr > td { padding: 12px 6px !important; } }
`;

export const brandName = 'Orbit by Noveum';
const brandOwner = 'Noveum';
export const senderLine = `Sent by ${brandName}, the task manager your workspace uses.`;

export function signed(text: string): string {
  return `${text.trimEnd()}\n\n${senderLine}`;
}

export const paragraphStyle = {
  color: palette.text,
  fontSize: '15px',
  lineHeight: '1.55',
  margin: '0 0 18px',
};
export const mutedStyle = { color: palette.muted, fontSize: '13px', lineHeight: '1.5', margin: 0 };
export const buttonStyle = {
  backgroundColor: palette.accent,
  borderRadius: '6px',
  color: palette.contrast,
  fontSize: '14px',
  fontWeight: 600,
  padding: '11px 17px',
  textDecoration: 'none',
};
export const cardStyle = {
  backgroundColor: palette.accentSoft,
  borderRadius: '8px',
  margin: '0 0 20px',
  padding: '18px',
};
export const mono = "'SFMono-Regular', Consolas, 'Liberation Mono', monospace";

export function ActionButton({ href, children }: { href: string; children: ReactNode }) {
  return (
    <Button
      className="fill"
      href={href}
      style={{ ...buttonStyle, lineHeight: '20px', textAlign: 'center' }}
    >
      {children}
      <span
        aria-hidden="true"
        data-skip-in-text="true"
        style={{ whiteSpace: 'nowrap', fontWeight: 500 }}
      >
        {'\u00a0→'}
      </span>
    </Button>
  );
}

export function Panel({ children }: { children: ReactNode }) {
  return (
    <table
      role="presentation"
      width="100%"
      cellPadding="0"
      cellSpacing="0"
      style={{ tableLayout: 'fixed', marginBottom: '10px' }}
    >
      <tbody>
        <tr>
          <td
            className="rule"
            style={{ border: `1px solid ${palette.border}`, borderRadius: '9px', padding: '14px' }}
          >
            {children}
          </td>
        </tr>
      </tbody>
    </table>
  );
}

export function Fields({
  items,
  large = false,
}: {
  items: readonly { label: string; value: string | number }[];
  large?: boolean;
}) {
  return (
    <table
      role="presentation"
      width="100%"
      cellPadding="0"
      cellSpacing="0"
      style={{ tableLayout: 'fixed' }}
    >
      <tbody>
        <tr>
          {items.map(({ label, value }, index) => (
            <td
              key={label}
              className="panel rule"
              style={{
                backgroundColor: palette.panel,
                padding: large ? '10px 7px' : '7px',
                verticalAlign: 'top',
                width: `${100 / items.length}%`,
                borderLeft: index ? `1px solid ${palette.border}` : undefined,
              }}
            >
              <span
                className="muted field-label"
                style={{
                  ...mutedStyle,
                  fontSize: '11px',
                  display: 'block',
                  minHeight: large ? '30px' : '18px',
                }}
              >
                {label}
              </span>{' '}
              <strong
                className="ink"
                style={{
                  display: 'block',
                  fontSize: large ? '23px' : '13px',
                  lineHeight: '1.35',
                  color: palette.text,
                }}
              >
                {value}
              </strong>
            </td>
          ))}
        </tr>
      </tbody>
    </table>
  );
}

export function Layout({
  preview,
  heading,
  category,
  tone = 'muted',
  children,
  footer,
}: {
  readonly preview: string;
  readonly heading: string;
  readonly category: string;
  readonly tone?: 'muted' | 'warning' | 'success' | 'danger';
  readonly children: ReactNode;
  readonly footer?: ReactNode;
}) {
  return (
    <Html lang="en">
      <Head>
        <meta name="viewport" content="width=device-width, initial-scale=1" />
        <meta name="color-scheme" content="light dark" />
        <meta name="supported-color-schemes" content="light dark" />
        <style>{theme}</style>
      </Head>
      <Preview>{preview}</Preview>
      <Body
        className="canvas"
        style={{
          backgroundColor: palette.canvas,
          margin: 0,
          padding: '32px 12px',
          fontFamily: "-apple-system, BlinkMacSystemFont, 'Segoe UI', Helvetica, Arial, sans-serif",
        }}
      >
        <Container
          className="sheet rule"
          style={{
            maxWidth: '600px',
            backgroundColor: palette.surface,
            border: `1px solid ${palette.border}`,
            borderRadius: '12px',
            overflow: 'hidden',
            tableLayout: 'fixed',
            overflowWrap: 'anywhere',
          }}
        >
          <Section className="pad" style={{ padding: '30px 32px' }}>
            <Row>
              <Column align="left" style={{ verticalAlign: 'middle', width: '40%' }}>
                <Text
                  className="ink"
                  style={{
                    color: palette.text,
                    fontSize: '19px',
                    lineHeight: '24px',
                    fontWeight: 700,
                    letterSpacing: '-0.7px',
                    margin: 0,
                    whiteSpace: 'nowrap',
                  }}
                >
                  <span aria-hidden="true" className="link" style={{ color: palette.accent }}>
                    ◉{' '}
                  </span>
                  Orbit
                  <span
                    className="muted"
                    style={{
                      color: palette.muted,
                      fontSize: '12px',
                      fontWeight: 500,
                      letterSpacing: 0,
                    }}
                  >
                    {` by ${brandOwner}`}
                  </span>
                </Text>
              </Column>
              <Column align="right" style={{ verticalAlign: 'middle' }}>
                <Text
                  className={tone}
                  style={{
                    ...mutedStyle,
                    color: palette[tone],
                    fontWeight: 500,
                    fontSize: '12px',
                    textAlign: 'right',
                  }}
                >
                  {category}
                </Text>
              </Column>
            </Row>
            <Hr className="rule" style={{ borderColor: palette.border, margin: '16px 0 24px' }} />
            <Heading
              className="ink"
              style={{
                color: palette.text,
                fontSize: '27px',
                fontWeight: 600,
                letterSpacing: '-0.8px',
                lineHeight: '1.2',
                margin: '0 0 14px',
              }}
            >
              {heading}
            </Heading>
            {children}
            <Hr className="rule" style={{ borderColor: palette.border, margin: '26px 0 14px' }} />
            <Text className="muted" style={mutedStyle}>
              {footer ?? 'You receive these updates through your Orbit notification settings.'}
            </Text>
            <Text className="muted" style={{ ...mutedStyle, fontSize: '12px', marginTop: '10px' }}>
              {senderLine}
            </Text>
          </Section>
        </Container>
      </Body>
    </Html>
  );
}

export function LinkLine({ url }: { readonly url: string }) {
  return (
    <Text className="muted" style={{ ...mutedStyle, marginTop: '16px' }}>
      Or use this link:{' '}
      <Link className="link" href={url} style={{ color: palette.accent, wordBreak: 'break-all' }}>
        {url}
      </Link>
    </Text>
  );
}
