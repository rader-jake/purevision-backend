// After-the-job texts, per shop: the review request and the referral invite.
//
//   reviewUrl           where "leave us a Google review" points
//   windowsOkAfterDays  from this many days after the job, the review text says windows can come down
//   raffle              null until the shop has a prize, a drawing date and written rules. Then:
//                       { prize: "...", drawing: "March 1", entriesPerReferral: 5, rulesUrl: "https://..." }
//                       and the referral text mentions it.
//
// Never tie a reward or raffle entry to leaving a review: Google removes incentivized reviews and can
// penalize the listing.
export const FOLLOW_UPS = {
  "pure-vision-tints": {
    reviewUrl: process.env.REVIEW_URL || "https://share.google/VSDq05imnu9Ii4o2m",
    windowsOkAfterDays: 3,
    raffle: null,
  },
};
