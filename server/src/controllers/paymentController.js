import Razorpay from 'razorpay';
import crypto from 'crypto';
import Order from '../models/orderModel.js';
import Cart from '../models/cartModel.js';
import { asyncHandler } from '../utils/asyncHandler.js';
import CustomError from '../utils/CustomError.js';
import Product from '../models/productModel.js';
import { sendEmail } from '../utils/sendEmail.js';
import { orderConfirmationTemplate } from '../utils/emailTemplate.js';

const razorpay = new Razorpay({
  key_id: process.env.RAZORPAY_KEY_ID,
  key_secret: process.env.RAZORPAY_KEY_SECRET,
});

const getPricedCart = async (userId) => {
  const cart = await Cart.findOne({ user: userId }).populate('items.product');
  if (!cart?.items.length) throw new CustomError('Cart is empty', 400);

  const orderItems = cart.items.map(({ product, quantity }) => {
    if (!product || !Number.isInteger(quantity) || quantity < 1 || quantity > product.stock) {
      throw new CustomError('One or more cart items are unavailable or exceed current stock', 409);
    }
    const discount = Math.min(Math.max(product.discount || 0, 0), 100);
    const price = Math.round(product.price * (1 - discount / 100) * 100) / 100;
    return { product: product._id, quantity, price };
  });

  const subtotal = orderItems.reduce((sum, item) => sum + item.price * item.quantity, 0);
  const shippingCost = subtotal >= 15000 ? 0 : 150;
  return { orderItems, totalPrice: Math.round((subtotal + shippingCost) * 100) / 100 };
};

export const createOrder = asyncHandler(async (req, res) => {
  const { shippingAddress } = req.body;
  const requiredAddressFields = ['street', 'city', 'state', 'zipCode', 'country'];
  if (!shippingAddress || requiredAddressFields.some((field) =>
    typeof shippingAddress[field] !== 'string' || !shippingAddress[field].trim()
  )) {
    throw new CustomError('Complete shipping address is required', 400);
  }

  const { orderItems, totalPrice } = await getPricedCart(req.user._id);
  const amount = Math.round(totalPrice * 100);
  const razorpayOrder = await razorpay.orders.create({
    amount,
    currency: 'INR',
    receipt: `receipt_${Date.now()}`,
    payment_capture: 1,
  });

  const order = await Order.create({
    user: req.user._id,
    orderItems,
    shippingAddress,
    totalPrice,
    status: 'pending',
    paymentStatus: 'pending',
    razorpay_order_id: razorpayOrder.id,
  });

  res.status(201).json({
    success: true,
    data: {
      orderId: order._id,
      razorpayOrderId: razorpayOrder.id,
      razorpayKeyId: process.env.RAZORPAY_KEY_ID,
      amount,
      currency: 'INR',
    },
  });
});

export const verifyPayment = asyncHandler(async (req, res) => {
  const { razorpay_order_id, razorpay_payment_id, razorpay_signature } = req.body;
  if (!razorpay_order_id || !razorpay_payment_id || !razorpay_signature) {
    throw new CustomError('Missing payment details', 400);
  }

  const body = `${razorpay_order_id}|${razorpay_payment_id}`;
  const expectedSignature = crypto
    .createHmac('sha256', process.env.RAZORPAY_KEY_SECRET)
    .update(body)
    .digest();
  let suppliedSignature;
  try {
    suppliedSignature = Buffer.from(razorpay_signature, 'hex');
  } catch {
    throw new CustomError('Invalid signature', 400);
  }
  if (suppliedSignature.length !== expectedSignature.length ||
      !crypto.timingSafeEqual(expectedSignature, suppliedSignature)) {
    throw new CustomError('Invalid signature', 400);
  }

  const order = await Order.findOne({
    user: req.user._id,
    razorpay_order_id,
  });
  if (!order) throw new CustomError('Payment order not found', 404);
  if (order.paymentStatus === 'paid') {
    if (order.razorpay_payment_id === razorpay_payment_id) {
      return res.status(200).json({ success: true, message: 'Payment already verified', data: order });
    }
    throw new CustomError('Payment order has already been completed', 409);
  }

  const payment = await razorpay.payments.fetch(razorpay_payment_id);
  if (payment.order_id !== razorpay_order_id ||
      payment.amount !== Math.round(order.totalPrice * 100) ||
      payment.currency !== 'INR' || payment.status !== 'captured') {
    throw new CustomError('Payment amount or status does not match the order', 400);
  }

  const decremented = [];
  for (const item of order.orderItems) {
    const result = await Product.updateOne(
      { _id: item.product, stock: { $gte: item.quantity } },
      { $inc: { stock: -item.quantity } }
    );
    if (result.modifiedCount !== 1) {
      await Promise.all(decremented.map(({ product, quantity }) =>
        Product.updateOne({ _id: product }, { $inc: { stock: quantity } })
      ));
      throw new CustomError('An item went out of stock during payment. Contact support for a refund.', 409);
    }
    decremented.push(item);
  }

  order.status = 'processing';
  order.paymentStatus = 'paid';
  order.razorpay_payment_id = razorpay_payment_id;
  order.razorpay_signature = razorpay_signature;
  try {
    await order.save();
  } catch (error) {
    await Promise.all(decremented.map(({ product, quantity }) =>
      Product.updateOne({ _id: product }, { $inc: { stock: quantity } })
    ));
    throw error;
  }

  const emailHtml = orderConfirmationTemplate(order, order.shippingAddress, order.orderItems, order.totalPrice);
  await sendEmail({ to: req.user.email, subject: 'ShopEase Order Confirmation', html: emailHtml });

  res.status(200).json({ success: true, message: 'Payment verified and order created', data: order });
});
