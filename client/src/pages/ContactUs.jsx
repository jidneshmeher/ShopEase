export default function ContactUs() {
  return (
    <section className="bg-white min-h-screen flex items-center">
      <div className="py-12 px-4 mx-auto max-w-screen-md text-center">
        <h2 className="text-3xl font-bold text-gray-900 mb-4">Contact Us</h2>
        <p className="text-gray-600 mb-8">
          Have a question or feedback? Email us using your preferred mail app.
        </p>
        <a
          href="mailto:meherjidnesh89@gmail.com?subject=ShopEase%20message"
          className="inline-block rounded-md bg-indigo-600 px-6 py-3 font-medium text-white hover:bg-indigo-700"
        >
          Email ShopEase
        </a>
        <p className="mt-4 text-sm text-gray-500">meherjidnesh89@gmail.com</p>
      </div>
    </section>
  );
}
