// -----------------------------------------------------------------------------
// The connection status shown in the Configuration screen of the integration.
//
// For somebody who is not technical, this line IS the user interface: it is
// the one place Gladys shows what the integration is doing. So it never says
// "connected" and stops there — it says what the user has to do next, in the
// order they have to do it:
//   1. nothing to show yet: locate the house in Gladys, or type a stop code;
//   2. devices waiting: open the Discovery tab and press "Add";
//   3. everything added: what is watched, and what an operator key would add.
//
// Each message fits in a couple of lines of the Configuration screen, and ends
// with the attribution of the data (`credited`): the terms of the open data ask
// for its source, its date and the fact that it is processed.
// -----------------------------------------------------------------------------

import { buildBlueprints, buildDiscoveredDevices } from './devices/index.js';
import { outageOf } from './devices/outage.js';
import { getSuggestions } from './devices/suggestions.js';
import { departuresSource, estimatedDailyRequests, hasApiKey, hasRealtime } from './config.js';
import { NETWORK } from './network.js';
import { stopListDate } from './api/stops.js';
import { timetableDate } from './api/timetable.js';

const KEY = NETWORK.realtime?.keyLabel;

/** "3 arrêts" — or its English twin. */
export function inventory(stops) {
  const plural = stops > 1 ? 's' : '';
  return { en: `${stops} stop${plural}`, fr: `${stops} arrêt${plural}` };
}

/**
 * The attribution of the data, with the date the terms ask for: the one of
 * the timetable in use or, before any timetable was read, the one of the stop
 * list the proposed stops come from.
 */
export function attribution() {
  const inUse = timetableDate();
  const text = inUse ? NETWORK.attribution : NETWORK.attribution.stopList;
  const date = inUse ?? stopListDate();
  return {
    en: text.en.replace('{date}', date),
    fr: text.fr.replace('{date}', date.split('-').reverse().join('/')),
  };
}

/**
 * A status message with the attribution of the data behind it: every state of
 * the status line carries it, since the stops, at least, are always there.
 * @param {{ en: string, fr: string }} message
 */
export function credited(message) {
  const { en, fr } = attribution();
  return { en: `${message.en} ${en}`, fr: `${message.fr} ${fr}` };
}

const NOTHING_YET = {
  no_location: {
    en: 'To find the stops near you, set the address of your house in Gladys (Settings → Houses), then save this configuration again. Or type a stop code below.',
    fr: 'Pour trouver les arrêts près de chez vous, indiquez l’adresse de votre maison dans Gladys (Paramètres → Maisons), puis enregistrez à nouveau cette configuration. Ou tapez un code d’arrêt ci-dessous.',
  },
  no_house: {
    en: 'Gladys did not share the location of your house: type a stop code below, or reinstall the integration and accept the location access.',
    fr: 'Gladys n’a pas partagé la position de votre maison : tapez un code d’arrêt ci-dessous, ou réinstallez l’intégration en acceptant l’accès à la position.',
  },
  failed: {
    en: 'The stops near your house could not be looked up right now: save the configuration again in a few minutes, or type a stop code below.',
    fr: 'Les arrêts près de chez vous n’ont pas pu être cherchés : enregistrez à nouveau la configuration dans quelques minutes, ou tapez un code d’arrêt ci-dessous.',
  },
  disabled: {
    en: 'Nothing to watch yet: type a stop code below, or turn the suggestions near your house back on.',
    fr: 'Rien à surveiller : tapez un code d’arrêt ci-dessous, ou réactivez les suggestions près de chez vous.',
  },
};

/**
 * What the status line says, and whether the integration counts as connected.
 *
 * @param {object} gladys
 * @param {ReturnType<import('./config.js').normalizeConfig>} config
 * @returns {{ connected: boolean, message: { en: string, fr: string } }}
 */
export function describeStatus(gladys, config) {
  const { connected, message } = situation(gladys, config);
  return { connected, message: credited(message) };
}

/** What `describeStatus` says before the attribution of the data. */
function situation(gladys, config) {
  const discovered = buildDiscoveredDevices(gladys, config);
  if (discovered.length === 0) {
    const reason = NOTHING_YET[getSuggestions().status] ?? NOTHING_YET.disabled;
    return { connected: false, message: reason };
  }

  const stops = discovered.length;

  if (departuresSource(config) === 'none') {
    return {
      connected: false,
      message: {
        en: `Stops need a ${KEY?.en ?? 'key'}, or the departures without a key turned on: see the documentation of the integration.`,
        fr: `Les arrêts demandent une ${KEY?.fr ?? 'clé'}, ou les passages sans clé activés : voir la documentation de l’intégration.`,
      },
    };
  }

  const created = new Set((gladys.devices ?? []).map((device) => device.external_id));
  const waiting = discovered.filter((device) => !created.has(device.external_id));
  const keyHint =
    !NETWORK.realtime || hasRealtime(config)
      ? { en: '', fr: '' }
      : {
          en: ` Without a key: a free ${NETWORK.operator} key adds the official real time.`,
          fr: ` Sans clé : une clé ${NETWORK.operator} gratuite ajoute le temps réel officiel.`,
        };

  // Devices whose source has not answered for a while (src/devices/outage.js):
  // said first, and "connected" only while another created device still reads.
  const createdKeys = buildBlueprints(gladys, config)
    .filter((blueprint) => created.has(blueprint.deviceExternalId(gladys)))
    .map((blueprint) => blueprint.key);
  const outage = outageOf(createdKeys);
  if (outage.keys.length > 0) {
    const why = outage.userMessage ?? {
      en: `${NETWORK.operator} is not answering right now.`,
      fr: `${NETWORK.operator} ne répond pas pour l’instant.`,
    };
    const all = outage.keys.length === createdKeys.length;
    return {
      connected: !all,
      message: {
        en: `${why.en} ${all ? 'Every device shows' : `${outage.keys.length} device(s) show`} “Unknown” or 999 until the next good read.`,
        fr: `${why.fr} ${all ? 'Tous les appareils affichent' : `${outage.keys.length} appareil(s) affiche(nt)`} « Inconnu » ou 999 jusqu’à la prochaine bonne lecture.`,
      },
    };
  }

  if (waiting.length > 0) {
    const what = inventory(waiting.length);
    return {
      connected: true,
      message: {
        en: `Ready: ${what.en} to add. Open the “Discover” tab of this integration and press “Add”.${keyHint.en}`,
        fr: `Prêt : ${what.fr} à ajouter. Ouvrez l’onglet « Découverte » de cette intégration et cliquez sur « Ajouter ».${keyHint.fr}`,
      },
    };
  }

  const what = inventory(stops);
  const requests = estimatedDailyRequests(config, { stops });
  const quota = hasApiKey(config)
    ? {
        en: ` (about ${requests} ${NETWORK.operator} requests a day).`,
        fr: ` (environ ${requests} requêtes ${NETWORK.operator} par jour).`,
      }
    : { en: '.', fr: '.' };
  return {
    connected: true,
    message: {
      en: `Connected. Watching ${what.en}${quota.en}${keyHint.en}`,
      fr: `Connecté. Surveille ${what.fr}${quota.fr}${keyHint.fr}`,
    },
  };
}
