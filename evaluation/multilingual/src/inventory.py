def available_stock(on_hand, reserved):
    return max(0, on_hand - reserved)


def needs_reorder(stock, threshold):
    return stock <= threshold
