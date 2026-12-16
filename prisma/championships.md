# Championship operations

Deploy the Prisma migration before exposing the tournament tab. No events are seeded. Each weekly or monthly occurrence requires its own row in `championships`. Use the database operator account for configuration. The public API only supports reads and authenticated registration.

1. Create a draft with kind `weekly` or `monthly`, explicit timestamps with UTC offsets for starts_at, ends_at and cutoff, min_seconds and max_seconds, minimum_age, uppercase country codes in countries, allowed symbols in tickers, rules and the pool in USD cents. Schedule one period per kind at a time.
2. Omit all three prize columns on SQL insert to allocate 60/25/15, with fractional cents from second and third assigned to first. Alternatively supply first_prize, second_prize and third_prize in cents. Review the exact amounts before publication.
3. Verify funding and approval independently before setting funded, approved and published. Publication locks the configuration. The API checks a self-declared birth date and country against the published rules. It stores the country and acceptance timestamp. Independently verify eligibility before awarding cash.
4. The existing bet resolution worker settles native predictions. The championship_bets view checks each entry separately. Registration closes one minimum duration before cutoff. Standings sum settled score_delta values and break ties by wins then ascending account ID.
5. After the end, review the standings and set finalized to true for that event ID. The trigger rejects unsettled or unscored eligible predictions. Results read the underlying predictions. Preserve those records and registrations. No payment or transfer occurs.

For an isolated migration check run `psql -v ON_ERROR_STOP=1 -f prisma/championship-check.sql` against an empty test database.
