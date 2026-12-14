import Order from '../models/orderModel.js';
import Cart from '../models/cartModel.js';
import Product from '../models/productModel.js';
import { asyncHandler } from '../utils/asyncHandler.js';
import CustomError from '../utils/CustomError.js';
import { sendEmail } from '../utils/sendEmail.js';
import { orderConfirmationTemplate } from "../utils/emailTemplate.js";

export const placeOrder = asyncHandler(async (req, res) => {
  const userId = req.user._id;
  const { shippingAddress } = req.body;

  const cart = await Cart.findOne({ user: userId }).populate("items.product");
  if (!cart || cart.items.length === 0) {
    throw new CustomError("Cart is empty", 400);
  }

  const unavailableItem = cart.items.find(({ product, quantity }) =>
    !product || !Number.isInteger(quantity) || quantity < 1 || quantity > product.stock
  );
  if (unavailableItem) {
    throw new CustomError('One or more cart items are unavailable or exceed current stock', 409);
  }

  const orderItems = cart.items.map(({ product, quantity }) => ({
    product: product._id,
    quantity,
    price: Math.round(product.price * (1 - Math.min(Math.max(product.discount || 0, 0), 100) / 100) * 100) / 100,
  }));

  const subtotal = orderItems.reduce(
    (sum, item) => sum + item.price * item.quantity,
    0
  );
  const shippingCost = subtotal >= 15000 ? 0 : 150;
  const totalPrice = subtotal + shippingCost;

  // Decrement only when enough stock remains. MongoDB applies this atomically,
  // so concurrent orders cannot both purchase the same final units.
  const decremented = [];
  for (const item of orderItems) {
    const result = await Product.updateOne(
      { _id: item.product, stock: { $gte: item.quantity } },
      { $inc: { stock: -item.quantity } }
    );
    if (result.modifiedCount !== 1) {
      await Promise.all(decremented.map(({ product, quantity }) =>
        Product.updateOne({ _id: product }, { $inc: { stock: quantity } })
      ));
      throw new CustomError('One or more items are out of stock', 409);
    }
    decremented.push(item);
  }

  let order;
  try {
    order = await Order.create({
      user: userId,
      orderItems,
      shippingAddress,
      totalPrice,
      status: "processing",
      paymentStatus: "pending",
    });
  } catch (error) {
    await Promise.all(decremented.map(({ product, quantity }) =>
      Product.updateOne({ _id: product }, { $inc: { stock: quantity } })
    ));
    throw error;
  }

  await Cart.findOneAndDelete({ user: userId });

  if (req.user.email) {
    const emailHtml = orderConfirmationTemplate(order, shippingAddress, orderItems, totalPrice);

    await sendEmail({
      to: req.user.email,
      subject: "ShopEase Order Confirmation",
      html: emailHtml,
    });
  }

  res.status(201).json({
    success: true,
    message: "Order placed successfully",
    data: order,
  });
});

export const getMyOrders = asyncHandler(async (req, res, next) => {
  const orders = await Order.find({ user: req.user._id }).populate('orderItems.product').sort({ createdAt: -1 });
  res.status(200).json({
    success: true,
    data: orders,
  });
});

export const getOrderById = asyncHandler(async (req, res, next) => {
  const order = await Order.findOne({ _id: req.params.id, user: req.user._id }).populate('orderItems.product');

  if (!order) {
    return next(new CustomError('Order not found', 404));
  }

  res.status(200).json({
    success: true,
    data: order,
  });
});

export const updateOrderStatus = asyncHandler(async (req, res, next) => {
  const orderId = req.params.id;
  const { status } = req.body;

  const allowedStatuses = ['pending', 'processing', 'shipped', 'delivered', 'cancelled'];
  if (!allowedStatuses.includes(status)) {
    return next(new CustomError('Invalid status', 400));
  }

  const order = await Order.findById(orderId);
  if (!order) {
    return next(new CustomError('Order not found', 404));
  }

  order.status = status;
  await order.save();

  res.json({ success: true, order });
});
