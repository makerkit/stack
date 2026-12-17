/** `reservationSchema` exactly as @makerkit/limits 0.1 exported it, for the upgrade test. */
export const previewSchema = `
  create table limits_reservation (
    tenant text not null,
    meter text not null,
    request_key text not null,
    window_start timestamptz not null,
    expires_at timestamptz not null,
    reserved integer not null check (reserved > 0),
    kind text not null check (kind in ('reservation', 'charge')),
    state text not null check (state in ('held', 'settled', 'released')),
    actual integer check (actual >= 0),
    check (kind <> 'charge' or state = 'settled'),
    check ((state = 'settled') = (actual is not null)),
    primary key (tenant, meter, request_key)
  );
  create index limits_reservation_live on limits_reservation (tenant, meter, window_start, expires_at)
    include (reserved) where state = 'held';
  create table limits_settled_usage (
    tenant text not null,
    meter text not null,
    window_start timestamptz not null,
    quantity numeric not null check (quantity >= 0),
    primary key (tenant, meter, window_start)
  );
`;
