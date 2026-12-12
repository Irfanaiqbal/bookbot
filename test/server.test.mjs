import test from "node:test";
import assert from "node:assert/strict";
process.env.NODE_ENV = "test";
const { allowedUrl, containsShowtimes, extractDetails, findBookTickets, movieArtwork, pageContext } = await import("../server.mjs");

test("accepts only BookMyShow HTTPS URLs", () => {
  assert.equal(allowedUrl("https://in.bookmyshow.com/kannur/movies/example/ET00123456").hostname, "in.bookmyshow.com");
  assert.throws(() => allowedUrl("http://bookmyshow.com/movie"));
  assert.throws(() => allowedUrl("https://bookmyshow.com.evil.test/movie"));
});

test("extracts URL metadata and an open booking signal", () => {
  const html = `<html><head><meta property="og:title" content="Example Film - Movie Tickets"><meta property="og:image" content="https://images.example/poster.jpg"></head><body><button>Book tickets</button></body></html>`;
  const result = extractDetails(new URL("https://in.bookmyshow.com/kannur/movies/example-film/ET00123456"), html);
  assert.equal(result.status, "open"); assert.equal(result.movie, "Example Film"); assert.equal(result.place, "kannur"); assert.equal(result.code, "ET00123456");
});

test("extracts the place from the current BookMyShow URL format", () => {
  const result = extractDetails(new URL("https://in.bookmyshow.com/movies/kannur/example-film/ET00123456"), `<title>Example | BookMyShow</title>`);
  assert.equal(result.place, "kannur"); assert.equal(result.code, "ET00123456");
});

test("closed signal takes priority", () => {
  const result = extractDetails(new URL("https://in.bookmyshow.com/kochi/movies/example/ET00999999"), `<title>Example | BookMyShow</title><p>Coming Soon</p>`);
  assert.equal(result.status, "closed");
});

test("uses real venue sessions as the booking-open signal", () => {
  assert.equal(containsShowtimes({ data: { showtimeWidgets: [{ data: [{ type: "venue-card", showtimes: [{ title: "7:00 PM" }] }] }] } }), true);
  assert.equal(containsShowtimes({ data: { header: {}, addOnWidgets: {} } }), false);
});

test("reads region data embedded in a BookMyShow page", () => {
  const context = pageContext(new URL("https://in.bookmyshow.com/movies/chennai/example/ET00123456"), `{"regionCode":"CHEN","Lat":"13.056","Long":"80.206","GeoHash":"tf3"}`);
  assert.deepEqual({ slug: context.slug, code: context.regionCode, lat: context.latitude }, { slug: "chennai", code: "CHEN", lat: "13.056" });
});

test("matches the Python checker's Book tickets CTA behavior", () => {
  assert.deepEqual(findBookTickets(`<a class="cta" href="/buytickets/example">Book Tickets</a>`), { found: true, bookingUrl: "/buytickets/example" });
  assert.equal(findBookTickets(`<button><span>Book ticket</span></button>`).found, true);
  assert.equal(findBookTickets(`<p>Bookings will open soon</p>`).found, false);
});

test("extracts BookMyShow movie cover artwork", () => {
  const cover = "https://assets-in.bmscdn.com/iedb/movies/images/mobile/thumbnail/xlarge/pathira-kurukkan-et00526591-1796806860.jpg";
  assert.equal(movieArtwork(`<script>{"image":"${cover.replaceAll("/", "\\/")}"}</script>`), cover);
});
