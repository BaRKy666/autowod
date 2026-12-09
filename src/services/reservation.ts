import { appendFileSync } from 'fs';
import { Page, ElementHandle } from 'puppeteer';
import {
  ButtonText,
  ReservationPreferences,
  ReservationResult,
  WeekDay,
} from '../types';
import { availableDays } from '../config';

const VALID_BUTTON_STATES = [
  'Entrenar',
  'Avisar',
  'Cambiar',
  'Finalizada',
  'Borrar',
];

export function parsePreferenceValue(value: string | null): {
  time: string | null;
  className: string | null;
} {
  if (!value) return { time: null, className: null };
  const [time, className] = value.split('|');
  return { time: time.trim() || null, className: className?.trim() || null };
}

function getTodaySeconds(): number {
  const today = new Date();
  today.setUTCHours(0, 0, 0, 0);
  return Math.floor(today.getTime() / 1000);
}

function getTimestampSecondsFromUrl(url: string): number {
  const match = url.match(/[?&]t=(\d+)/);
  return match ? Number(match[1]) : getTodaySeconds();
}

export async function goToReservations(page: Page): Promise<void> {
  const todayInSeconds = getTodaySeconds();
  const currentUrl = page.url();
  const currentDomain = new URL(currentUrl).origin;
  const targetUrl = `${currentDomain}/athlete/reservas.aspx?t=${todayInSeconds}`;

  // Pausa breve y clic humano en el enlace de Reservar clases si está visible
  await new Promise(r => setTimeout(r, 1500));
  const reservasLink = await page.$('a[href*="reservas.aspx"]');

  if (reservasLink) {
    console.log('Pulsando enlace "Reservar clases" del menú...');
    await Promise.all([
      page.waitForNavigation({ waitUntil: 'domcontentloaded', timeout: 30000 }).catch(() => {}),
      reservasLink.click(),
    ]);
  } else {
    await page.goto(targetUrl, {
      waitUntil: 'domcontentloaded',
      referer: currentUrl,
    });
  }

  // Esperar hasta 30s por si Cloudflare hace su comprobación automática
  await page
    .waitForFunction(
      () =>
        !document.title.toLowerCase().includes('just a moment') &&
        !document.title.toLowerCase().includes('un momento'),
      { timeout: 30000 }
    )
    .catch(() => {});

  // Si llegamos a reservas sin el parámetro ?t=, cargamos la fecha de hoy
  if (
    page.url().includes('reservas.aspx') &&
    !page.url().includes('t=') &&
    !(await page.title()).toLowerCase().includes('just a moment')
  ) {
    await page.goto(targetUrl, {
      waitUntil: 'domcontentloaded',
      referer: page.url(),
    });
  }

  await page
    .waitForSelector('a.next, div[data-magellan-destination]', {
      timeout: 20000,
    })
    .catch(() => {});

  // Cerrar posibles avisos emergentes del box
  await page.keyboard.press('Escape').catch(() => {});
  await page
    .evaluate(() => {
      const keywords = ['aceptar', 'entendido', 'cerrar', 'ok'];
      const btns = Array.from(
        document.querySelectorAll('button, a.button, input[type="button"]')
      );
      for (const b of btns) {
        const txt = (b.textContent || (b as HTMLInputElement).value || '')
          .trim()
          .toLowerCase();
        if (keywords.includes(txt)) (b as HTMLElement).click();
      }
    })
    .catch(() => {});

  console.log(
    'Título pantalla reservas:',
    await page.title(),
    '| URL real:',
    page.url()
  );
}

export async function getReservationState(
  reservationButton: ElementHandle<Element>
): Promise<ButtonText | null> {
  const buttonText = await reservationButton.evaluate(
    el => el.textContent?.trim() || null
  );
  return buttonText as ButtonText | null;
}

export function getReservationKey(time: string): string {
  return `h${time.replace(':', '')}00`;
}

export async function goToNextDay(page: Page): Promise<void> {
  await page.waitForSelector('a.next', { timeout: 20000 });
  await page.click('a.next');
  await page.waitForNetworkIdle({ timeout: 5000 }).catch(() => {});
}

export async function getWeekDayFromUrl(page: Page): Promise<string> {
  const weekDayInSeconds = getTimestampSecondsFromUrl(page.url());
  const weekDay = new Date(weekDayInSeconds * 1000);
  return weekDay
    .toLocaleDateString('en-US', { weekday: 'long', timeZone: 'UTC' })
    .toLocaleLowerCase();
}

export async function getDateFromUrl(page: Page): Promise<string> {
  const weekDayInSeconds = getTimestampSecondsFromUrl(page.url());
  return Intl.DateTimeFormat('en-US', {
    year: 'numeric',
    month: 'long',
    day: 'numeric',
  }).format(new Date(weekDayInSeconds * 1000));
}

export function getISODateFromUrl(page: Page): string {
  const seconds = getTimestampSecondsFromUrl(page.url());
  return new Date(seconds * 1000).toISOString().split('T')[0];
}

async function findReservationButton(
  page: Page,
  reservationKey: string,
  className: string | null
): Promise<ElementHandle<Element> | null> {
  await page
    .waitForSelector('div[data-magellan-destination]', { timeout: 15000 })
    .catch(() => {});

  const allButtons = await page.$$(
    `div[data-magellan-destination="${reservationKey}"] button`
  );

  // Filtrar solo botones de acción de reserva (ignorar botones como "Wod")
  const actionButtons: ElementHandle<Element>[] = [];
  for (const btn of allButtons) {
    const text = await btn.evaluate(el => el.textContent?.trim() ?? '');
    if (VALID_BUTTON_STATES.includes(text)) {
      actionButtons.push(btn);
    }
  }

  if (actionButtons.length === 0) {
    const keys = await page.$$eval('div[data-magellan-destination]', els =>
      els.map(e => e.getAttribute('data-magellan-destination'))
    );
    console.log('Buscaba:', reservationKey);
    console.log('URL:', page.url());
    console.log('Slots en pantalla:', keys.join(', ') || '(ninguno)');
    return null;
  }

  if (!className || actionButtons.length === 1) return actionButtons[0];

  for (const button of actionButtons) {
    const cardText = await button.evaluate((el, validStates) => {
      let current: Element | null = el.parentElement;
      let bestText = current?.textContent ?? '';
      while (current && !current.hasAttribute('data-magellan-destination')) {
        const btns = Array.from(current.querySelectorAll('button')).filter(b =>
          validStates.includes(b.textContent?.trim() ?? '')
        );
        if (btns.length > 1) break;
        bestText = current.textContent ?? '';
        current = current.parentElement;
      }
      return bestText;
    }, VALID_BUTTON_STATES);

    if (cardText.toLowerCase().includes(className.toLowerCase())) {
      return button;
    }
  }

  console.log(
    `⚠️ Class "${className}" not found at this time slot — using first available`
  );
  return actionButtons[0];
}

export async function makeReservation(
  page: Page,
  preference: string | null
): Promise<ReservationResult> {
  const { time, className } = parsePreferenceValue(preference);
  const weekDay = await getWeekDayFromUrl(page);
  const date = getISODateFromUrl(page);
  const pageTitle = await page.$('.mainTitle');
  const pageTitleText =
    (await pageTitle?.evaluate(el => el.textContent?.trim())) ?? '';

  if (!time) {
    return {
      success: false,
      message: `📅 No time scheduled for ${weekDay}s`,
      weekDay,
      date,
    };
  }

  const reservationKey = getReservationKey(time);
  const reservationButton = await findReservationButton(
    page,
    reservationKey,
    className
  );
  if (!reservationButton) {
    return {
      success: false,
      message: `🔍 No reservation slot found for ${await getDateFromUrl(
        page
      )} at ${time}`,
      weekDay,
      time,
    };
  }

  const state = await getReservationState(reservationButton);
  if (!state) {
    return {
      success: false,
      message: `⚠️ Unable to determine reservation status for ${await getDateFromUrl(
        page
      )} at ${time}`,
      weekDay,
      time,
    };
  }

  const result: ReservationResult = {
    success: true,
    message: '',
    weekDay,
    date,
    time,
    state,
  };

  switch (state as string) {
    case 'Entrenar':
      await reservationButton.click();
      await page.waitForNetworkIdle({ timeout: 5000 }).catch(() => {});
      result.message = `✅ ${pageTitleText} (${time}${className ? ` - ${className}` : ''}) Successfully booked! 💪`;
      break;
    case 'Avisar':
      await reservationButton.click();
      await page.waitForNetworkIdle({ timeout: 5000 }).catch(() => {});
      result.message = `⏳ ${pageTitleText} (${time}${className ? ` - ${className}` : ''}) Added to waiting list. Fingers crossed! 🤞`;
      break;
    case 'Cambiar':
      result.message = `⚠️ ${pageTitleText} (${time}) You're already booked for a different time slot`;
      result.success = false;
      break;
    case 'Finalizada':
      result.message = `❌ ${pageTitleText} (${time}) This class has already finished`;
      result.success = false;
      break;
    case 'Borrar':
      result.message = `ℹ️ ${pageTitleText} (${time}${className ? ` - ${className}` : ''}) You're already booked`;
      result.success = false;
      break;
    default:
      result.message = `❓ ${pageTitleText} Unknown button state: "${state}"`;
      result.success = false;
      break;
  }

  return result;
}

function writeJobSummary(
  dayResults: Array<{ weekDay: string; result: ReservationResult }>,
  counts: {
    booked: number;
    waitlisted: number;
    alreadyBooked: number;
    skipped: number;
    other: number;
  }
) {
  const summaryFile = process.env.GITHUB_STEP_SUMMARY;
  if (!summaryFile) return;

  const statusLabel = (result: ReservationResult): string => {
    if (!result.time) return '⏭️ Skipped';
    if (result.state === 'Entrenar' && result.success) return '✅ Booked';
    if (result.state === 'Avisar' && result.success) return '⏳ Waitlisted';
    if (result.state === 'Borrar') return 'ℹ️ Already booked';
    if (result.state === 'Finalizada') return '❌ Class already finished';
    if (result.state === 'Cambiar') return '⚠️ Booked at a different time';
    if (result.state) return `❓ ${result.state}`;
    return '🔍 Slot not found';
  };

  const rows = dayResults.map(({ weekDay, result }) => {
    const day = weekDay.charAt(0).toUpperCase() + weekDay.slice(1);
    const time = result.time ?? '—';
    return `| ${day} | ${time} | ${statusLabel(result)} |`;
  });

  const totals = [
    counts.booked > 0 ? `**${counts.booked} booked**` : null,
    counts.waitlisted > 0 ? `${counts.waitlisted} waitlisted` : null,
    counts.alreadyBooked > 0 ? `${counts.alreadyBooked} already booked` : null,
    counts.skipped > 0 ? `${counts.skipped} skipped` : null,
    counts.other > 0 ? `${counts.other} other` : null,
  ]
    .filter(Boolean)
    .join(' · ');

  const lines = [
    '## 🏋️ AutoWOD Booking Results',
    '',
    '| Day | Time | Status |',
    '|-----|------|--------|',
    ...rows,
    '',
    totals,
    '',
  ];
  appendFileSync(summaryFile, lines.join('\n'));
}

export async function processReservations(
  page: Page,
  preferences: ReservationPreferences
): Promise<Array<{ weekDay: string; result: ReservationResult }>> {
  const dayResults: Array<{ weekDay: string; result: ReservationResult }> = [];
  let booked = 0;
  let waitlisted = 0;
  let alreadyBooked = 0;
  let other = 0;
  let skipped = 0;

  for (let i = 0; i < availableDays; i++) {
    const weekDay = await getWeekDayFromUrl(page);
    const preference = preferences[weekDay as WeekDay];
    const entries = preference
      ? preference
          .split(',')
          .map(s => s.trim())
          .filter(Boolean)
      : [];

    if (entries.length === 0) {
      const result = await makeReservation(page, null);
      dayResults.push({ weekDay, result });
      console.log(result.message);
      skipped++;
    } else {
      for (const entry of entries) {
        const result = await makeReservation(page, entry);
        dayResults.push({ weekDay, result });
        console.log(result.message);

        if (result.state === 'Entrenar' && result.success) {
          booked++;
        } else if (result.state === 'Avisar' && result.success) {
          waitlisted++;
        } else if (result.state === 'Borrar') {
          alreadyBooked++;
        } else {
          other++;
        }
      }
    }

    if (i === availableDays - 1) break;

    const dateBefore = getISODateFromUrl(page);
    await goToNextDay(page);
    if (getISODateFromUrl(page) === dateBefore) {
      console.log(
        `📆 ${dateBefore} is the last bookable day for now — stopping.`
      );
      break;
    }
  }

  console.log(
    `📊 Summary -> booked: ${booked}, waitlist: ${waitlisted}, already booked: ${alreadyBooked}, skipped (no time): ${skipped}, other: ${other}`
  );
  writeJobSummary(dayResults, {
    booked,
    waitlisted,
    alreadyBooked,
    skipped,
    other,
  });
  return dayResults;
}
