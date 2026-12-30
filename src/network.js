// -----------------------------------------------------------------------------
// The transit network this integration serves: the public transport of
// Poznań (Poland) — the city and suburban buses and the trams — as published
// in open data by the city's public transport authority (www.ztm.poznan.pl,
// "Otwarte dane").
//
// Everything that names the network or its feeds lives here, so the rest of
// the code reads "the network", "the feeds" — and the sister integrations
// (Kraków, MiWay, Hamilton, Adelaide…) differ from this one by this file,
// their gtfs/ folder and their texts, more than by their logic.
//
// One thing sets Poznań apart: its TripUpdates give, for each running trip,
// ONE delay and a stop_sequence, without any stop_id nor any time. A
// departure is the timetable time plus that delay, so the timetable of the
// day is read at run time (src/api/timetable.js).
//
// The brand of the authority is never a name the integration shows (store
// name, device prefix, messages) and no logo is used: the terms of the open
// data forbid the logos of the city and of its authority. The name is only
// written in the attribution of the data, which the terms ask for, and in the
// trademark notice of the docs.
// -----------------------------------------------------------------------------

/** The open data of the network: no key, no account. */
const SITE = 'https://www.ztm.poznan.pl';

/** The time zone of the network: the times of the timetable are local. */
export const TIME_ZONE = 'Europe/Warsaw';

export const NETWORK = {
  /** How the messages name the source of the data: the open feed, not the brand. */
  operator: 'Poznań GTFS',
  /** The device names start with it: "Poznań – Rondo Kaponiera RKAP71". */
  stopPrefix: 'Poznań – ',
  /** The language of the texts when the user did not choose one. */
  defaultLanguage: 'en',
  /** Poznań stop codes are letters then the number of the pole ("RKAP71"): no padding. */
  stopCodeDigits: null,

  /** The static GTFS: one archive per period, listed on a page of the open data. */
  gtfs: {
    /** The page that lists every archive, with its size and its publication time. */
    listUrl: `${SITE}/otwarte-dane/gtfsfiles/`,
    /**
     * The address of an archive of the list. An unknown name answers 200 with
     * another archive: the reader checks the name the answer carries.
     * @param {string} name "20261223_20261224.zip"
     */
    archiveUrl: (name) =>
      `${SITE}/pl/dla-deweloperow/getGTFSFile/?file=${encodeURIComponent(name)}`,
    // The terms the redistributed stop table stays under; written into gtfs/*.json.
    termsUrl: `${SITE}/otwarte-dane/dla-deweloperow/`,
  },

  /** Transitous ids are the GTFS stop_ids behind this prefix: `pl-Poznań_3282`. */
  transitousPrefix: 'pl-Poznań_',

  /** The Poznań real time, open: no key, no account. */
  realtime: {
    keyless: true,
    keyLabel: null,
    portal: `${SITE}/otwarte-dane/gtfs-rt/`,
    tripUpdatesUrl: `${SITE}/pl/dla-deweloperow/getGtfsRtFile?file=trip_updates.pb`,
    /** Never read the TripUpdates feed faster than every 30 s. */
    rebuildMs: 30_000,
    /**
     * The request of the feed: nothing to add.
     * @param {string} url
     */
    authorize: (url) => ({ url, headers: {} }),
  },

  /**
   * The attribution the terms ask for: the source, the date of the data and
   * the fact that they were processed. `{date}` is the publication date of
   * the timetable in use (src/api/timetable.js).
   */
  attribution: {
    en: 'Source: ZTM Poznań, timetable published on {date}, times computed by this integration.',
    fr: 'Source : ZTM Poznań, horaires publiés le {date}, heures calculées par cette intégration.',
    /**
     * The same before any timetable was read: the stops proposed come from the
     * list shipped with the image (gtfs/stops.json), `{date}` is its own.
     */
    stopList: {
      en: 'Source: ZTM Poznań, stop list published on {date}, processed by this integration.',
      fr: 'Source : ZTM Poznań, liste des arrêts publiée le {date}, traitée par cette intégration.',
    },
  },

  /** The search example of the "Find a stop" answers: a network landmark. */
  examples: { search: 'Rondo Kaponiera' },
};
