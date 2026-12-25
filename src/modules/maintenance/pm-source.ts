/** The client's standard preventive-maintenance plan, copied into a plant on request. */
const group = (equipment: string, offsetDays: number, rows: Array<[string, string, 'weekly' | 'monthly']>) =>
  rows.map(([part, action, frequency]) => ({ equipment, offsetDays, part, action, frequency, owner: 'Maintenance Team' }));

export const PM_SOURCE_PLAN = [
  ...group('Sewage Transfer Pumps', 0, [
    ['Pump casing and seal', 'Check leakage and operating condition', 'weekly'],
    ['Motor and bearings', 'Review temperature, noise and vibration', 'weekly'],
    ['Discharge system', 'Review pressure and flow readings', 'weekly'],
    ['Coupling and mounting', 'Inspect alignment and fasteners per procedure', 'monthly'],
  ]),
  ...group('Air Blowers', 1, [
    ['Inlet filter', 'Inspect filter condition', 'weekly'],
    ['Lubrication system', 'Check oil level and leakage if applicable', 'weekly'],
    ['Motor and bearings', 'Review temperature and vibration', 'weekly'],
    ['Air discharge', 'Review pressure and temperature readings', 'weekly'],
    ['Drive belts or coupling', 'Inspect condition per OEM', 'monthly'],
  ]),
  ...group('Centrifuge Machines', 2, [
    ['Drive system', 'Review noise and vibration readings', 'weekly'],
    ['Lubrication system', 'Check levels and service indication per OEM', 'weekly'],
    ['Feed and discharge', 'Inspect visible leakage and buildup', 'weekly'],
    ['Bearings', 'Review temperature and service hours', 'weekly'],
    ['Wear components', 'Review wear inspection due date', 'monthly'],
  ]),
];
