import test from "node:test";
import assert from "node:assert/strict";
import { parsePriceMessage } from "./pasted-price.ts";

test("reads a forwarded bot price message, not km or minutes", () => {
  const message = "רייד המחירון הרישמי 🤖\n\n🗺️ ירושלים ⇔ כפר טרומן\n\n🛤️ מרחק משוער - 54 ק״מ\n⌚️ זמן משוער - 48 דקות\n🧾 סוג מחירון - סטנדרטי 🥈\n\n🚗 4 מק' - ₪200\n♾️ צדדים - ₪380\n\n🚙 6 מק' קטן - ₪270\n♾️ צדדים - ₪480\n\n🚐 6 מק' מרווח - ₪320\n♾️ צדדים - ₪570\n\n🚌 7 מק' (סיינה)- ₪340\n♾️ צדדים - ₪610\n\n⏳ המתנה בצדדים - עד שעה\n\n--------\n\n🗺️ תוספת שכונות - ירושלים\n🚗 4 מק' - ₪220\n♾️ צדדים - ₪400";
  assert.deepEqual(parsePriceMessage(message), {
    name: "ירושלים ⇔ כפר טרומן", priceMatrix: [200, 380, 270, 480, 320, 570, 340, 610],
    distance: "54 ק״מ", duration: "48 דקות", level: "סטנדרטי 🥈", waitTime: "עד שעה",
  });
  assert.equal(parsePriceMessage("120 220"), null);
});
