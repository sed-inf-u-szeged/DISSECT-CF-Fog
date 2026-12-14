"""Frozen run-time preferences; absent settings keep legacy runs reproducible."""
FAMILIES = ('LSTM', 'TCN', 'GRU', 'PatchTST')


def validate_selection(mobility, workload, comparison_models, load_models, capacity):
    mobility_allowed = {'legacy', 'auto', 'HoldPosition', 'ConstantVelocity', 'LSTM'}
    mobility_allowed.update(m for m in comparison_models if m in FAMILIES or m == 'IMM/Kalman')
    load_allowed = {'legacy', 'auto', 'LR', 'ARIMA', 'SeasonalNaive32', *load_models}
    if not isinstance(mobility, str) or mobility not in mobility_allowed:
        raise ValueError('Enable the preferred mobility model before selecting it for control')
    if not isinstance(workload, str) or workload not in load_allowed:
        raise ValueError('Enable the preferred workload model before selecting it for control')
    if not capacity and (mobility != 'legacy' or workload != 'legacy'):
        raise ValueError('Control model preferences require predictive capacity control')
    return mobility, workload
